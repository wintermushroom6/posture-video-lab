// app.js — 视频导入/播放控制/姿态检测与滤波循环/整段扫描曲线/定格记录与双图对比/导出/设置/PWA更新
import { MODES, analyze, drawOverlay, drawCrosshair, StatsTracker, fmtItem } from './angles.js';
import { MODEL_PRESETS, getGeminiConfig, setGeminiConfig, analyzeWithGemini, renderGeminiHTML, geminiToText, geminiMusclesToText } from './gemini.js';
import { FILTER_MODES, PoseSmoother } from './filter.js';
import { scanVideo, getChartGroups, renderScanChartSVG, renderExtremaHTML, fmtTime } from './chart.js';
import { renderCompareHTML, compareToText } from './compare.js';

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
const settings = Object.assign(
  { source: 'local', fps: 30, cross: false, mode: 'sideStatic', rate: 1, filter: 'light', scanInterval: 0.15 },
  safeJSON(localStorage.getItem(SKEY), {}),
);
const saveSettings = () => localStorage.setItem(SKEY, JSON.stringify(settings));
const abs = (u) => new URL(u, location.href).href;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const modeInfo = (id) => MODES.find((m) => m.id === id) || MODES[0];
const modeName = (id) => { const m = modeInfo(id); return `${m.zh} ${m.en}`; };

let landmarker = null, initToken = 0, pose = null, result = null, lastVideoTime = -1, lastTs = 0;
let objectURL = null, fileName = '', dragging = false, needDraw = true, lastAI = null;
let scanning = false, scanAbort = null, scanData = null, scanGroupId = null;
let pickedIds = [], cmpPair = null;
const stats = new StatsTracker();
const smoother = new PoseSmoother(settings.filter);

/** 严格单调递增时间戳（供主循环与整段扫描共用，避免 seek 回退导致 MediaPipe VIDEO 模式报错） */
function nextDetectTs() {
  let ts = performance.now();
  if (ts <= lastTs) ts = lastTs + 1;
  lastTs = ts;
  return ts;
}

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
const fmtT = fmtTime;

// ———————————————— MediaPipe 初始化（本地优先，GPU→CPU 回退）————————————————
async function probe(url) {
  try { const r = await fetch(url, { method: 'HEAD', cache: 'no-store' }); return r.ok; } catch { return false; }
}
async function initPose() {
  const token = ++initToken;
  try { landmarker?.close(); } catch { /* ignore */ }
  landmarker = null; pose = null; result = null; smoother.reset(); renderMetrics();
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
    landmarker = lm; lastVideoTime = -1; smoother.reset();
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
  if (!scanning && !dragging && video.duration) {
    $('#seek').value = String(Math.round((video.currentTime / video.duration) * 1000));
    $('#tCur').textContent = fmtT(video.currentTime);
  }
  if (!scanning && landmarker && video.readyState >= 2 && video.videoWidth && video.currentTime !== lastVideoTime) {
    const prevT = lastVideoTime;
    const curT = video.currentTime;
    lastVideoTime = curT;
    const isContinuous = !video.paused && !dragging && prevT >= 0 && curT > prevT;
    let rawPose = null;
    try {
      const r = landmarker.detectForVideo(video, nextDetectTs());
      rawPose = r.landmarks?.[0] || null;
    } catch (e) { console.warn(e); rawPose = null; }
    pose = smoother.apply(rawPose, curT, isContinuous);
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
  if (scanning) scanAbort?.abort();
  if (objectURL) URL.revokeObjectURL(objectURL);
  objectURL = URL.createObjectURL(f); fileName = f.name;
  video.src = objectURL; video.load();
  $('#emptyHint').hidden = true;
  stats.reset(); smoother.reset(); scanData = null; pose = null; result = null; lastVideoTime = -1; renderMetrics();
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
video.addEventListener('pause', () => { $('#btnPlay').textContent = '▶'; smoother.reset(); });
video.addEventListener('ended', () => { $('#btnPlay').textContent = '▶'; smoother.reset(); });

// ———————————————— 播放控制与滤波开关 ————————————————
$('#btnPlay').onclick = () => {
  if (!video.src) return $('#fileInput').click();
  if (video.paused || video.ended) video.play().catch((e) => toast('播放失败：' + e.message)); else video.pause();
};
function jumpToTime(t, label = '') {
  if (!video.duration) return;
  video.pause();
  smoother.reset();
  const clamped = Math.min(video.duration, Math.max(0, t));
  video.currentTime = clamped;
  lastVideoTime = -1;
  $('#tCur').textContent = fmtT(clamped);
  $('#seek').value = String(Math.round((clamped / video.duration) * 1000));
  if (label) toast(`已跳至 ${fmtT(clamped)}（${label}），可点「扫描曲线」返回曲线`, 4000);
}
const step = (dir) => {
  if (!video.duration) return;
  video.pause();
  smoother.reset();
  video.currentTime = Math.min(video.duration, Math.max(0, video.currentTime + dir / (settings.fps || 30)));
};
$('#btnPrev').onclick = () => step(-1);
$('#btnNext').onclick = () => step(1);
const seek = $('#seek');
seek.addEventListener('input', () => {
  dragging = true;
  smoother.reset();
  if (video.duration) { video.currentTime = (seek.value / 1000) * video.duration; $('#tCur').textContent = fmtT(video.currentTime); }
});
seek.addEventListener('change', () => { dragging = false; smoother.reset(); });
seek.addEventListener('pointerup', () => { dragging = false; smoother.reset(); });

function syncRateButtons() {
  document.querySelectorAll('#speeds [data-rate]').forEach((b) => b.classList.toggle('on', +b.dataset.rate === settings.rate));
  $('#btnCross').classList.toggle('on', settings.cross);
}
document.querySelectorAll('#speeds [data-rate]').forEach((b) => (b.onclick = () => {
  settings.rate = +b.dataset.rate; video.playbackRate = settings.rate; saveSettings(); syncRateButtons();
}));
$('#btnCross').onclick = () => { settings.cross = !settings.cross; saveSettings(); syncRateButtons(); needDraw = true; };

function syncFilterButton() {
  const fm = FILTER_MODES.find((f) => f.id === settings.filter) || FILTER_MODES[1];
  settings.filter = fm.id;
  smoother.setMode(fm.id);
  const btn = $('#btnFilter');
  btn.innerHTML = `滤波:${esc(fm.zh)}<small>${esc(fm.en)}</small>`;
  btn.classList.toggle('on', fm.id !== 'off');
}
$('#btnFilter').onclick = () => {
  const idx = FILTER_MODES.findIndex((f) => f.id === settings.filter);
  const next = FILTER_MODES[(idx + 1) % FILTER_MODES.length];
  settings.filter = next.id;
  saveSettings();
  syncFilterButton();
  toast(`关键点平滑滤波：${next.zh}（仅连续播放生效）`);
};

const modeSel = $('#mode');
modeSel.innerHTML = MODES.map((m, i) => `<option value="${m.id}">${i + 1}. ${m.zh} · ${m.en}</option>`).join('');
modeSel.value = settings.mode;
modeSel.onchange = () => {
  settings.mode = modeSel.value; saveSettings();
  stats.reset(); smoother.reset(); scanData = null; recompute();
};

// ———————————————— 整段视频扫描与角度曲线 ————————————————
function renderScanView() {
  const tabsEl = $('#scanTabs');
  const chartEl = $('#scanChart');
  const extEl = $('#scanExtrema');
  if (!scanData || scanData.mode !== settings.mode) {
    tabsEl.innerHTML = '';
    chartEl.innerHTML = '<p class="muted small">点击「开始扫描」遍历整段视频，自动绘制关键角度/偏移曲线并标出极值帧。</p>';
    extEl.innerHTML = '';
    return;
  }
  const groups = getChartGroups(scanData.mode);
  if (!groups.some((g) => g.id === scanGroupId)) scanGroupId = groups[0].id;
  tabsEl.innerHTML = groups.map((g) => `<button type="button" class="scan-tab${g.id === scanGroupId ? ' on' : ''}" data-group="${esc(g.id)}">${esc(g.label)}</button>`).join('');
  chartEl.innerHTML = renderScanChartSVG(scanData, scanGroupId, video.currentTime);
  extEl.innerHTML = renderExtremaHTML(scanData.extrema);
}

function setScanningUI(active) {
  scanning = active;
  $('#btnScanStart').disabled = active;
  $('#scanInterval').disabled = active;
  $('#btnScanCancel').hidden = !active;
  $('#scanProgWrap').hidden = !active;
}

$('#btnScan').onclick = () => {
  if (!video.src || !video.duration) return toast('请先导入视频');
  if (!landmarker) return toast('模型尚未就绪，请稍候');
  $('#scanModeLbl').textContent = modeName(settings.mode);
  $('#scanInterval').value = String(settings.scanInterval || 0.15);
  renderScanView();
  $('#dlgScan').showModal();
};

$('#scanInterval').onchange = () => {
  settings.scanInterval = +$('#scanInterval').value || 0.15;
  saveSettings();
};

$('#btnScanStart').onclick = async () => {
  if (scanning) return;
  if (!video.src || !video.duration) return toast('请先导入视频');
  if (!landmarker) return toast('模型尚未就绪');
  const interval = +$('#scanInterval').value || 0.15;
  settings.scanInterval = interval; saveSettings();
  scanAbort = new AbortController();
  setScanningUI(true);
  $('#scanProg').value = 0;
  $('#scanProgTxt').textContent = '准备扫描…';
  try {
    const res = await scanVideo({
      video,
      landmarker,
      mode: settings.mode,
      interval,
      filterMode: settings.filter,
      getNextTs: nextDetectTs,
      analyzeFn: analyze,
      signal: scanAbort.signal,
      onProgress: (done, total, t) => {
        const pct = Math.round((done / total) * 100);
        $('#scanProg').value = pct;
        $('#scanProgTxt').textContent = `${pct}%（${done}/${total} · ${fmtT(t)}）`;
      },
    });
    scanData = { ...res, fileName };
    scanGroupId = getChartGroups(settings.mode)[0].id;
    renderScanView();
    toast(`扫描完成：共 ${res.samples.length} 帧`);
  } catch (e) {
    if (e?.name === 'AbortError') toast('已取消扫描');
    else toast(`扫描失败：${e?.message || e}`);
  } finally {
    scanAbort = null;
    setScanningUI(false);
    smoother.reset();
    lastVideoTime = -1;
  }
};

$('#btnScanCancel').onclick = () => scanAbort?.abort();
$('#btnScanClose').onclick = () => $('#dlgScan').close();
$('#dlgScan').addEventListener('close', () => { if (scanning) scanAbort?.abort(); });

$('#scanTabs').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-group]');
  if (!btn || !scanData) return;
  scanGroupId = btn.dataset.group;
  renderScanView();
});

$('#scanChart').addEventListener('click', (e) => {
  if (!scanData?.samples?.length) return;
  const pt = e.target.closest('[data-time]');
  let targetT = pt ? Number(pt.dataset.time) : NaN;
  if (!Number.isFinite(targetT)) {
    const svg = e.target.closest('svg.chart-svg');
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const vbW = 600;
    const padL = Number(svg.dataset.padL) || 46;
    const plotW = Number(svg.dataset.plotW) || 538;
    const maxT = Number(svg.dataset.maxT) || video.duration || 1;
    const svgX = ((e.clientX - rect.left) / Math.max(1, rect.width)) * vbW;
    const frac = Math.max(0, Math.min(1, (svgX - padL) / plotW));
    const approxT = frac * maxT;
    let nearest = scanData.samples[0];
    let bestD = Infinity;
    for (const s of scanData.samples) {
      const d = Math.abs(s.t - approxT);
      if (d < bestD) { bestD = d; nearest = s; }
    }
    targetT = nearest.t;
  }
  if (!Number.isFinite(targetT)) return;
  $('#dlgScan').close();
  jumpToTime(targetT, '曲线选点');
});

$('#scanExtrema').addEventListener('click', (e) => {
  const btn = e.target.closest('.extrema-btn[data-time]');
  if (!btn) return;
  const t = Number(btn.dataset.time);
  const label = btn.querySelector('b')?.textContent || '极值帧';
  if (btn.dataset.group) scanGroupId = btn.dataset.group;
  $('#dlgScan').close();
  jumpToTime(t, label);
});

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

// ———————————————— 记录面板与双图对比 ————————————————
const itemValue = (i) => fmtItem({ ...i, value: i.value ?? NaN });
function syncCompareBtn() {
  const btn = $('#btnRecCompare');
  btn.disabled = pickedIds.length !== 2;
  btn.textContent = `双图对比 (${pickedIds.length}/2)`;
}
function renderRecords() {
  const list = loadRecords();
  const validSet = new Set(list.map((r) => r.id));
  pickedIds = pickedIds.filter((id) => validSet.has(id));
  syncCompareBtn();
  const kb = Math.round(((localStorage.getItem(RKEY) || '').length * 2) / 1024);
  $('#recCount').textContent = `${list.length} 条 · 约 ${kb} KB`;
  $('#recList').innerHTML = list.length ? list.map((r) => {
    const picked = pickedIds.includes(r.id);
    return `
    <article class="rec${picked ? ' picked' : ''}" data-id="${esc(r.id)}">
      <img src="${r.img}" alt="定格图">
      <div class="info">
        <label class="rec-chk"><input type="checkbox" data-act="pick"${picked ? ' checked' : ''}><span>${picked ? '已选对比' : '勾选对比'}</span></label>
        <b>${esc(r.modeName)}</b>
        <span>${esc(new Date(r.createdAt).toLocaleString())} · 视频 ${fmtT(r.videoTime)}</span>
        <span class="mini">${r.items.slice(0, 3).map((i) => `${esc(i.zh)} ${esc(itemValue(i))}`).join(' / ') || '无角度数据'}</span>
        <div class="btns"><button type="button" data-act="dl">下载图</button><button type="button" data-act="ai">AI 解读</button><button type="button" data-act="del" class="danger">删除</button></div>
      </div>
    </article>`;
  }).join('') : '<p class="muted">暂无记录。播放到关键帧后点「定格记录」。</p>';
}
$('#btnRecords').onclick = () => { renderRecords(); $('#dlgRecords').showModal(); };
$('#btnRecClose').onclick = () => $('#dlgRecords').close();
$('#recList').addEventListener('change', (e) => {
  const chk = e.target.closest('input[data-act="pick"]');
  if (!chk) return;
  const id = chk.closest('.rec').dataset.id;
  if (chk.checked) {
    pickedIds = pickedIds.filter((x) => x !== id);
    pickedIds.push(id);
    if (pickedIds.length > 2) pickedIds.shift();
  } else {
    pickedIds = pickedIds.filter((x) => x !== id);
  }
  renderRecords();
});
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
$('#btnRecCompare').onclick = () => {
  if (pickedIds.length !== 2) return toast('请先勾选 2 条记录');
  const list = loadRecords();
  const pair = pickedIds.map((id) => list.find((r) => r.id === id)).filter(Boolean);
  if (pair.length !== 2) return toast('所选记录已失效，请重新勾选');
  // 按创建时间升序排列：A = 较早记录（前），B = 较晚记录（后）
  pair.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  cmpPair = pair;
  $('#cmpOut').innerHTML = renderCompareHTML(pair[0], pair[1]);
  $('#dlgCompare').showModal();
};
$('#btnCmpClose').onclick = () => $('#dlgCompare').close();
$('#btnCmpCopy').onclick = async () => {
  if (!cmpPair) return;
  try { await navigator.clipboard.writeText(compareToText(cmpPair[0], cmpPair[1])); toast('对比报告已复制'); } catch { toast('复制失败'); }
};
async function clearAll() {
  if (!loadRecords().length) return toast('没有记录');
  if (await confirmDialog('确定清空全部定格记录？建议先导出。此操作不可恢复。')) {
    localStorage.removeItem(RKEY); pickedIds = []; renderRecords(); toast('已清空');
  }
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
  try { await navigator.clipboard.writeText(geminiToText(lastAI)); toast('已复制全文'); } catch { toast('复制失败'); }
};
$('#btnAICopyMuscles').onclick = async () => {
  if (!lastAI) return;
  const text = geminiMusclesToText(lastAI);
  if (!text) return toast('当前结果暂无肌群清单');
  try { await navigator.clipboard.writeText(text); toast('已复制肌群清单'); } catch { toast('复制失败'); }
};

// ———————————————— 设置 ————————————————
function setKeyVisible(show) {
  const inp = $('#setKey'), btn = $('#btnToggleKey');
  inp.classList.toggle('masked', !show);
  btn.textContent = show ? '隐藏' : '显示';
  btn.setAttribute('aria-pressed', String(show));
  btn.setAttribute('aria-label', show ? '隐藏 API Key' : '显示 API Key');
}
function syncModelPreset(modelName) {
  const m = (modelName || '').trim();
  $('#setModelPreset').value = MODEL_PRESETS.includes(m) ? m : '__custom__';
}
function openSettings() {
  const g = getGeminiConfig();
  $('#setSource').value = settings.source; $('#setFps').value = settings.fps;
  $('#setKey').value = g.apiKey; $('#setModel').value = g.model;
  syncModelPreset(g.model);
  $('#setThinking').value = g.thinkingLevel;
  setKeyVisible(false);
  $('#dlgSettings').returnValue = '';
  $('#dlgSettings').showModal();
}
$('#btnSettings').onclick = openSettings;
$('#btnToggleKey').onclick = () => setKeyVisible($('#setKey').classList.contains('masked'));
$('#setModelPreset').onchange = () => {
  const v = $('#setModelPreset').value;
  if (v !== '__custom__') $('#setModel').value = v;
  else $('#setModel').focus();
};
$('#setModel').oninput = () => syncModelPreset($('#setModel').value);
$('#btnCancelSettings').onclick = () => $('#dlgSettings').close('cancel');
$('#btnSaveSettings').onclick = () => $('#dlgSettings').close('save');
$('#dlgSettings').addEventListener('close', () => {
  setKeyVisible(false);
  if ($('#dlgSettings').returnValue !== 'save') return;
  setGeminiConfig({
    apiKey: $('#setKey').value,
    model: $('#setModel').value,
    thinkingLevel: $('#setThinking').value,
  });
  settings.fps = Math.min(240, Math.max(10, +$('#setFps').value || 30));
  const changed = $('#setSource').value !== settings.source;
  settings.source = $('#setSource').value; saveSettings();
  toast('设置已保存');
  if (changed) initPose();
});
$('#btnClearKey').onclick = async () => {
  if (await confirmDialog('确定清除本机保存的 Gemini API Key？')) {
    setGeminiConfig({ apiKey: '', model: $('#setModel').value, thinkingLevel: $('#setThinking').value });
    $('#setKey').value = '';
    toast('已清除');
  }
};

// ———————————————— PWA 与底部更新提示条 ————————————————
let waitingSW = null, swReloading = false;
function showUpdateBar(sw) {
  waitingSW = sw;
  $('#updateBar').hidden = false;
}
$('#btnUpdateReload').onclick = () => {
  if (!waitingSW) return location.reload();
  $('#btnUpdateReload').disabled = true;
  $('#btnUpdateReload').textContent = '更新中…';
  waitingSW.postMessage({ type: 'SKIP_WAITING' });
};
$('#btnUpdateDismiss').onclick = () => { $('#updateBar').hidden = true; };

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (swReloading) return;
    swReloading = true;
    location.reload();
  });
  navigator.serviceWorker.register('./sw.js').then((reg) => {
    if (reg.waiting && navigator.serviceWorker.controller) showUpdateBar(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      nw?.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) showUpdateBar(nw);
      });
    });
  }).catch((e) => console.warn('SW register failed', e));
}

syncRateButtons();
syncFilterButton();
renderMetrics();
initPose();
