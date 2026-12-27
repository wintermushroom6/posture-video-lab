// app.js — 视频导入/播放控制/姿态检测循环/定格记录/导出/设置
import { MODES, analyze, drawOverlay, drawCrosshair, StatsTracker, fmtItem } from './angles.js';
import { getGeminiConfig, setGeminiConfig, analyzeWithGemini, renderGeminiHTML, geminiToText } from './gemini.js';

// —— MediaPipe 资源（版本需与 .github/workflows/deploy.yml 中 MP_VERSION 一致）——
const MP_VERSION = '0.10.14';
const CDN = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const SOURCES = {
  local: { bundle: './assets/mediapipe/vision_bundle.mjs', wasm: './assets/mediapipe/wasm', model: './assets/mediapipe/pose_landmarker_lite.task' },
  cdn: { bundle: `${CDN}/vision_bundle.mjs`, wasm: `${CDN}/wasm`, model: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task' },
};

const $ = (s) => document.querySelector(s);
const video = $('#video'), canvas = $('#overlay'), ctx = canvas.getContext('2d'), stage = $('#stage');
const SKEY = 'pvl.settings', RKEY = 'pvl.records';
const safeJSON = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const settings = Object.assign({ source: 'local', fps: 30, cross: false, mode: 'sideStatic', rate: 1 }, safeJSON(localStorage.getItem(SKEY), {}));
const saveSettings = () => localStorage.setItem(SKEY, JSON.stringify(settings));
const abs = (u) => new URL(u, location.href).href;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const modeInfo = (id) => MODES.find((m) => m.id === id) || MODES[0];
const modeName = (id) => { const m = modeInfo(id); return `${m.zh} ${m.en}`; };

let landmarker = null, initToken = 0, pose = null, result = null, lastVideoTime = -1, lastTs = 0;
let objectURL = null, fileName = '', dragging = false, needDraw = true, lastAI = null;
const stats = new StatsTracker();

// ———————————————— UI helpers ————————————————
function setStatus(t, cls = '') { const el = $('#status'); el.textContent = t; el.className = 'status ' + cls; }
let toastTimer;
function toast(msg, ms = 3500) { const el = $('#toast'); el.textContent = msg; el.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => (el.hidden = true), ms); }
function confirmDialog(msg) {
  return new Promise((resolve) => {
    const d = $('#dlgConfirm'); $('#confirmMsg').textContent = msg; d.returnValue = '';
    d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true });
    d.showModal();
  });
}
const fmtT = (t) => { t = Math.max(0, t || 0); const m = Math.floor(t / 60); return `${m}:${(t - m * 60).toFixed(2).padStart(5, '0')}`; };

// ———————————————— MediaPipe 初始化（本地优先，GPU→CPU 回退）————————————————
async function probe(url) {
  try { const r = await fetch(url, { method: 'HEAD', cache: 'no-store' }); return r.ok; } catch { return false; }
}
async function initPose() {
  const token = ++initToken;
  try { landmarker?.close(); } catch { /* ignore */ }
  landmarker = null; pose = null; result = null; renderMetrics();
  const src = SOURCES[settings.source] || SOURCES.local;
  setStatus(settings.source === 'cdn' ? '加载 CDN 模型…' : '加载本地模型…');
  if (settings.source === 'local') {
    const [a, b] = await Promise.all([probe(src.bundle), probe(src.model)]);
    if (!a || !b) {
      setStatus('本地模型缺失', 'err');
      toast('未找到本地 MediaPipe 资源（./assets/mediapipe/）。请确认站点由 GitHub Actions 部署完成；或打开 ⚙ 设置，将来源切换为「官方 CDN 备用」。', 9000);
      return;
    }
  }
  try {
    const vision = await import(abs(src.bundle));
    const fileset = await vision.FilesetResolver.forVisionTasks(abs(src.wasm));
    const make = (delegate) => vision.PoseLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: abs(src.model), delegate },
      runningMode: 'VIDEO', numPoses: 1,
      minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
    });
    let lm, delegate = 'GPU';
    try { lm = await make('GPU'); } catch (e) { console.warn('GPU delegate failed, fallback CPU', e); delegate = 'CPU'; lm = await make('CPU'); }
    if (token !== initToken) { lm.close(); return; }
    landmarker = lm; lastVideoTime = -1;
    setStatus(`模型就绪 · ${delegate}`, 'ok');
    renderMetrics();
  } catch (e) {
    console.error(e);
    if (token !== initToken) return;
    setStatus('模型加载失败', 'err');
    toast(`MediaPipe 加载失败：${e.message || e}。可在 ⚙ 设置中切换资源来源后重试。`, 9000);
  }
}

// ———————————————— 画布尺寸 / DPR / 坐标映射 ————————————————
function fitCanvas() {
  const r = stage.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(r.width * dpr));
  canvas.height = Math.max(1, Math.round(r.height * dpr));
  needDraw = true;
}
/** 与 video 的 object-fit: contain 完全一致的内容矩形（画布像素） */
function contentRect(cw, ch, vw, vh) {
  const s = Math.min(cw / vw, ch / vh), w = vw * s, h = vh * s;
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}
function drawScene(g, rect, s, summary = false) {
  if (settings.cross) drawCrosshair(g, rect, s);
  if (pose && result) drawOverlay(g, result, pose, video.videoWidth, video.videoHeight, rect, s, summary,
    summary ? `${modeName(settings.mode)} · ${fmtT(video.currentTime)}` : '');
}
function draw() {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!video.videoWidth) return;
  drawScene(ctx, contentRect(canvas.width, canvas.height, video.videoWidth, video.videoHeight), window.devicePixelRatio || 1);
}
new ResizeObserver(fitCanvas).observe(stage);

// ———————————————— 检测循环 ————————————————
function recompute() {
  result = pose && video.videoWidth ? analyze(settings.mode, pose, video.videoWidth, video.videoHeight) : null;
  renderMetrics(); needDraw = true;
}
function loop() {
  requestAnimationFrame(loop);
  if (!dragging && video.duration) {
    $('#seek').value = String(Math.round((video.currentTime / video.duration) * 1000));
    $('#tCur').textContent = fmtT(video.currentTime);
  }
  if (landmarker && video.readyState >= 2 && video.videoWidth && video.currentTime !== lastVideoTime) {
    lastVideoTime = video.currentTime;
    let ts = performance.now(); if (ts <= lastTs) ts = lastTs + 1; lastTs = ts; // 时间戳须单调递增（回拖也安全）
    try {
      const r = landmarker.detectForVideo(video, ts);
      pose = r.landmarks?.[0] || null;
    } catch (e) { console.warn(e); pose = null; }
    recompute();
    if (result) stats.push(result);
  }
  if (needDraw) { draw(); needDraw = false; }
}
requestAnimationFrame(loop);

const fmtNum = (n, d = 1) => (Math.abs(n) < 0.5 * 10 ** -d ? 0 : n).toFixed(d);

function renderMetrics() {
  const el = $('#metrics');
  if (!result) {
    el.innerHTML = `<div class="hint">${!landmarker ? '模型未就绪 · Model not ready' : video.src ? '未检测到人体 · No pose detected' : '请导入视频 · Import a video'}｜模式：${esc(modeName(settings.mode))}</div>`;
    return;
  }
  el.innerHTML = result.items.map((it) => {
    const st = stats.get(it.key);
    const d = it.digits ?? 1;
    const v = Number.isFinite(it.value)
      ? `${fmtNum(it.value, d)}<small>${esc(it.unit)}${it.note ? ' ' + esc(it.note) : ''}</small>`
      : '—';
    const statLine = st && st.n > 1
      ? `<div class="s" title="min / avg / max">${fmtNum(st.min, d)} / ${fmtNum(st.sum / st.n, d)} / ${fmtNum(st.max, d)}${esc(it.unit)}</div>`
      : '';
    return `<div class="m${it.warn ? ' warn' : ''}"><div class="k">${esc(it.zh)}<small>${esc(it.en)}</small></div><div class="v">${v}</div>${statLine}</div>`;
  }).join('') + `<div class="hint">${esc(result.hint)}　小字：min / avg / max</div>`;
}

// ———————————————— 视频导入 ————————————————
$('#fileInput').addEventListener('change', (e) => {
  const f = e.target.files?.[0]; if (!f) return;
  if (objectURL) URL.revokeObjectURL(objectURL);
  objectURL = URL.createObjectURL(f); fileName = f.name;
  video.src = objectURL; video.load();
  $('#emptyHint').hidden = true;
  stats.reset(); pose = null; result = null; lastVideoTime = -1; renderMetrics();
  e.target.value = '';
});
video.addEventListener('loadedmetadata', () => {
  $('#tDur').textContent = fmtT(video.duration);
  video.playbackRate = settings.rate;
  fitCanvas();
  try { video.currentTime = 0.001; } catch { /* iOS 首帧显示 */ }
});
video.addEventListener('error', () => toast('视频无法解码（建议使用 H.264 MP4 或手机原生录制格式）'));
video.addEventListener('play', () => ($('#btnPlay').textContent = '❚❚'));
video.addEventListener('pause', () => ($('#btnPlay').textContent = '▶'));
video.addEventListener('ended', () => ($('#btnPlay').textContent = '▶'));

// ———————————————— 播放控制 ————————————————
$('#btnPlay').onclick = () => {
  if (!video.src) return $('#fileInput').click();
  if (video.paused || video.ended) video.play().catch((e) => toast('播放失败：' + e.message)); else video.pause();
};
const step = (dir) => {
  if (!video.duration) return;
  video.pause();
  video.currentTime = Math.min(video.duration, Math.max(0, video.currentTime + dir / (settings.fps || 30)));
};
$('#btnPrev').onclick = () => step(-1);
$('#btnNext').onclick = () => step(1);
const seek = $('#seek');
seek.addEventListener('input', () => {
  dragging = true;
  if (video.duration) { video.currentTime = (seek.value / 1000) * video.duration; $('#tCur').textContent = fmtT(video.currentTime); }
});
seek.addEventListener('change', () => (dragging = false));
seek.addEventListener('pointerup', () => (dragging = false));

function syncRateButtons() {
  document.querySelectorAll('#speeds [data-rate]').forEach((b) => b.classList.toggle('on', +b.dataset.rate === settings.rate));
  $('#btnCross').classList.toggle('on', settings.cross);
}
document.querySelectorAll('#speeds [data-rate]').forEach((b) => (b.onclick = () => {
  settings.rate = +b.dataset.rate; video.playbackRate = settings.rate; saveSettings(); syncRateButtons();
}));
$('#btnCross').onclick = () => { settings.cross = !settings.cross; saveSettings(); syncRateButtons(); needDraw = true; };

const modeSel = $('#mode');
modeSel.innerHTML = MODES.map((m, i) => `<option value="${m.id}">${i + 1}. ${m.zh} · ${m.en}</option>`).join('');
modeSel.value = settings.mode;
modeSel.onchange = () => { settings.mode = modeSel.value; saveSettings(); stats.reset(); recompute(); };

// ———————————————— 合成图 / 定格记录 ————————————————
function composeFrame(maxSide) {
  if (!video.videoWidth) return null;
  const vw = video.videoWidth, vh = video.videoHeight, k = Math.min(1, maxSide / Math.max(vw, vh));
  const c = document.createElement('canvas');
  c.width = Math.round(vw * k); c.height = Math.round(vh * k);
  const g = c.getContext('2d');
  g.drawImage(video, 0, 0, c.width, c.height);
  drawScene(g, { x: 0, y: 0, w: c.width, h: c.height }, Math.max(c.width, c.height) / 700, true);
  return c;
}
const loadRecords = () => safeJSON(localStorage.getItem(RKEY), []);
function saveRecords(list) {
  try { localStorage.setItem(RKEY, JSON.stringify(list)); return true; } catch (e) {
    console.warn(e);
    toast('本地存储空间不足：请在「记录」中导出后删除旧记录或清空，再重试。', 7000);
    return false;
  }
}
const snapshotPayload = () => ({
  mode: settings.mode, modeName: modeName(settings.mode), side: result?.side || null,
  videoTime: +video.currentTime.toFixed(3), fileName,
  items: (result?.items || []).map(({ key, zh, en, value, unit, digits, note, warn }) => ({ key, zh, en, value: Number.isFinite(value) ? +value.toFixed(2) : null, unit, digits, note, warn })),
  stats: stats.summary(),
});
$('#btnSnap').onclick = () => {
  const c = composeFrame(960);
  if (!c) return toast('请先导入视频');
  if (!result) toast('当前帧未检测到人体，将仅保存画面');
  const rec = { id: Date.now().toString(36), createdAt: new Date().toISOString(), ...snapshotPayload(), img: c.toDataURL('image/jpeg', 0.72) };
  const list = loadRecords(); list.unshift(rec);
  if (saveRecords(list)) {
    toast('已定格保存 ✓'); stage.classList.remove('flash'); void stage.offsetWidth; stage.classList.add('flash');
  }
};

// ———————————————— 记录面板 ————————————————
const itemValue = (i) => fmtItem({ ...i, value: i.value ?? NaN });
function renderRecords() {
  const list = loadRecords();
  const kb = Math.round(((localStorage.getItem(RKEY) || '').length * 2) / 1024);
  $('#recCount').textContent = `${list.length} 条 · 约 ${kb} KB`;
  $('#recList').innerHTML = list.length ? list.map((r) => `
    <article class="rec" data-id="${esc(r.id)}">
      <img src="${r.img}" alt="定格图">
      <div class="info">
        <b>${esc(r.modeName)}</b>
        <span>${esc(new Date(r.createdAt).toLocaleString())} · 视频 ${fmtT(r.videoTime)}</span>
        <span class="mini">${r.items.slice(0, 3).map((i) => `${esc(i.zh)} ${esc(itemValue(i))}`).join(' / ') || '无角度数据'}</span>
        <div class="btns"><button data-act="dl">下载图</button><button data-act="ai">AI 解读</button><button data-act="del" class="danger">删除</button></div>
      </div>
    </article>`).join('') : '<p class="muted">暂无记录。播放到关键帧后点「定格记录」。</p>';
}
$('#btnRecords').onclick = () => { renderRecords(); $('#dlgRecords').showModal(); };
$('#btnRecClose').onclick = () => $('#dlgRecords').close();
$('#recList').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]'); if (!btn) return;
  const id = btn.closest('.rec').dataset.id;
  const list = loadRecords(), rec = list.find((r) => r.id === id); if (!rec) return;
  if (btn.dataset.act === 'dl') saveImage(rec.img, `posture-${rec.mode}-${rec.id}.jpg`);
  if (btn.dataset.act === 'ai') { const { img, id: _i, ...payload } = rec; runAI(img, payload); }
  if (btn.dataset.act === 'del' && await confirmDialog('确定删除这条定格记录？此操作不可恢复。')) {
    saveRecords(list.filter((r) => r.id !== id)); renderRecords();
  }
});
async function clearAll() {
  if (!loadRecords().length) return toast('没有记录');
  if (await confirmDialog('确定清空全部定格记录？建议先导出。此操作不可恢复。')) { localStorage.removeItem(RKEY); renderRecords(); toast('已清空'); }
}
$('#btnRecClear').onclick = clearAll;
$('#btnClearAll').onclick = clearAll;

// ———————————————— 导出 ————————————————
function downloadBlob(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
async function saveImage(dataUrl, name) {
  const blob = await (await fetch(dataUrl)).blob();
  const file = new File([blob], name, { type: 'image/jpeg' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  downloadBlob(blob, name);
}
function buildReport(md) {
  const list = loadRecords();
  if (!list.length) { toast('没有可导出的记录'); return null; }
  const out = [md ? '# 体态视频评估单 Posture Assessment' : '体态视频评估单 Posture Assessment', `导出时间：${new Date().toLocaleString()}`, ''];
  list.forEach((r, n) => {
    out.push(md ? `## ${n + 1}. ${r.modeName}` : `【${n + 1}】${r.modeName}`);
    out.push(`时间：${new Date(r.createdAt).toLocaleString()}｜视频：${r.fileName || '-'} @ ${fmtT(r.videoTime)}${r.side ? `｜观测侧：${r.side}` : ''}`, '');
    if (md) out.push('| 指标 Metric | 数值 Value | 范围 min/avg/max | 提示 |', '|---|---|---|---|');
    for (const i of r.items) {
      const s = r.stats?.[i.key]; const rng = s ? `${s.min} / ${s.avg} / ${s.max}${i.unit || ''}` : '-';
      out.push(md ? `| ${i.zh} ${i.en} | ${itemValue(i)} | ${rng} | ${i.warn ? '⚠️' : ''} |` : `- ${i.zh} ${i.en}：${itemValue(i)}（${rng}）${i.warn ? ' ⚠' : ''}`);
    }
    out.push('');
  });
  out.push(md ? '> 仅供体态观察与训练参考，不构成医疗诊断。2D 视频测量受拍摄角度与遮挡影响。' : '注：仅供参考，不构成医疗诊断。');
  return out.join('\n');
}
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '');
$('#btnExpMd').onclick = () => { const t = buildReport(true); if (t) downloadBlob(new Blob([t], { type: 'text/markdown' }), `posture-report-${stamp()}.md`); };
$('#btnExpTxt').onclick = () => { const t = buildReport(false); if (t) downloadBlob(new Blob([t], { type: 'text/plain' }), `posture-report-${stamp()}.txt`); };
$('#btnExpJson').onclick = () => {
  const list = loadRecords().map(({ img, ...r }) => r);
  if (!list.length) return toast('没有可导出的记录');
  downloadBlob(new Blob([JSON.stringify(list, null, 2)], { type: 'application/json' }), `posture-angles-${stamp()}.json`);
};

// ———————————————— Gemini AI 解读 ————————————————
let aiAbort = null;
async function runAI(imageDataUrl, payload) {
  aiAbort?.abort();
  const ctrl = new AbortController();
  aiAbort = ctrl;
  const out = $('#aiOut'); lastAI = null;
  out.innerHTML = '<p class="muted">正在请求 Gemini，请稍候…</p>';
  if (!$('#dlgAI').open) $('#dlgAI').showModal();
  try {
    const res = await analyzeWithGemini({ imageDataUrl, payload, signal: ctrl.signal });
    if (aiAbort !== ctrl) return;
    lastAI = res;
    out.innerHTML = renderGeminiHTML(lastAI);
  } catch (e) {
    if (e?.name === 'AbortError' || aiAbort !== ctrl) return;
    out.innerHTML = `<p class="err">${esc(e?.message || String(e))}</p>`;
  } finally {
    if (aiAbort === ctrl) aiAbort = null;
  }
}
$('#btnAI').onclick = () => {
  if (!getGeminiConfig().apiKey) { toast('请先在设置中填写 Gemini API Key'); return openSettings(); }
  const c = composeFrame(1024);
  if (!c) return toast('请先导入视频并定位到关键帧');
  if (!result) return toast('当前帧未检测到人体');
  runAI(c.toDataURL('image/jpeg', 0.8), snapshotPayload());
};
$('#btnAIClose').onclick = () => $('#dlgAI').close();
$('#dlgAI').addEventListener('close', () => { aiAbort?.abort(); aiAbort = null; });
$('#btnAICopy').onclick = async () => {
  if (!lastAI) return;
  try { await navigator.clipboard.writeText(geminiToText(lastAI)); toast('已复制'); } catch { toast('复制失败'); }
};

// ———————————————— 设置 ————————————————
function setKeyVisible(show) {
  const inp = $('#setKey'), btn = $('#btnToggleKey');
  inp.classList.toggle('masked', !show);
  btn.textContent = show ? '隐藏' : '显示';
  btn.setAttribute('aria-pressed', String(show));
  btn.setAttribute('aria-label', show ? '隐藏 API Key' : '显示 API Key');
}
function openSettings() {
  const g = getGeminiConfig();
  $('#setSource').value = settings.source; $('#setFps').value = settings.fps;
  $('#setKey').value = g.apiKey; $('#setModel').value = g.model;
  setKeyVisible(false);
  $('#dlgSettings').returnValue = '';
  $('#dlgSettings').showModal();
}
$('#btnSettings').onclick = openSettings;
$('#btnToggleKey').onclick = () => setKeyVisible($('#setKey').classList.contains('masked'));
$('#btnCancelSettings').onclick = () => $('#dlgSettings').close('cancel');
$('#btnSaveSettings').onclick = () => $('#dlgSettings').close('save');
$('#dlgSettings').addEventListener('close', () => {
  setKeyVisible(false);
  if ($('#dlgSettings').returnValue !== 'save') return;
  setGeminiConfig({ apiKey: $('#setKey').value, model: $('#setModel').value });
  settings.fps = Math.min(240, Math.max(10, +$('#setFps').value || 30));
  const changed = $('#setSource').value !== settings.source;
  settings.source = $('#setSource').value; saveSettings();
  toast('设置已保存');
  if (changed) initPose();
});
$('#btnClearKey').onclick = async () => {
  if (await confirmDialog('确定清除本机保存的 Gemini API Key？')) { setGeminiConfig({ apiKey: '', model: $('#setModel').value }); $('#setKey').value = ''; toast('已清除'); }
};

// ———————————————— PWA ————————————————
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('./sw.js').then((reg) => {
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      nw?.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) toast('新版本已就绪，关闭并重新打开应用即可更新。', 6000);
      });
    });
  }).catch((e) => console.warn('SW register failed', e));
}

syncRateButtons();
renderMetrics();
initPose();
