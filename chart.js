// chart.js — 整段视频扫描、极值帧检测与纯内联 SVG 角度曲线（零外部库）
import { PoseSmoother } from './filter.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function fmtTime(t) {
  t = Math.max(0, t || 0);
  const m = Math.floor(t / 60);
  return `${m}:${(t - m * 60).toFixed(2).padStart(5, '0')}`;
}

/** 各模式曲线分组定义（每组共享同一单位，保证 Y 轴比例清晰） */
export const CHART_GROUPS = {
  frontSquat: [
    {
      id: 'knees',
      label: '左右膝角 (°)',
      unit: '°',
      series: [
        { key: 'kneeL', name: '左膝角', color: '#4fc3f7' },
        { key: 'kneeR', name: '右膝角', color: '#ffab40' },
      ],
    },
    {
      id: 'fppa',
      label: '膝内扣 FPPA (°)',
      unit: '°',
      series: [
        { key: 'fppaL', name: '左内扣', color: '#ff5252' },
        { key: 'fppaR', name: '右内扣', color: '#ffd600' },
      ],
    },
    {
      id: 'shift',
      label: '重心侧移 (%髋宽)',
      unit: '%髋宽',
      series: [
        { key: 'shift', name: '重心侧移', color: '#69f0ae' },
      ],
    },
  ],
  sideSquat: [
    {
      id: 'squat',
      label: '躯干/胫骨/屈膝 (°)',
      unit: '°',
      series: [
        { key: 'trunk', name: '躯干前倾', color: '#ffee58' },
        { key: 'tibia', name: '胫骨前倾', color: '#69f0ae' },
        { key: 'kneeFlex', name: '屈膝角', color: '#00e5ff' },
      ],
    },
    {
      id: 'shoulder',
      label: '肩外展/活动度 ROM (°)',
      unit: '°',
      series: [
        { key: 'shL', name: '左肩角', color: '#4fc3f7' },
        { key: 'shR', name: '右肩角', color: '#ffab40' },
      ],
    },
  ],
  sideStatic: [
    {
      id: 'head',
      label: '头前引/颅椎角 (°)',
      unit: '°',
      series: [
        { key: 'headFwd', name: '头前引角', color: '#ffee58' },
        { key: 'cva', name: '颅椎角≈', color: '#00e5ff' },
      ],
    },
    {
      id: 'offsets',
      label: '体段偏移 (%H)',
      unit: '%H',
      series: [
        { key: 'earOff', name: '耳偏移', color: '#ffab40' },
        { key: 'shOff', name: '肩偏移', color: '#4fc3f7' },
        { key: 'hipOff', name: '髋偏移', color: '#69f0ae' },
        { key: 'knOff', name: '膝偏移', color: '#ce93d8' },
      ],
    },
  ],
  frontStatic: [
    {
      id: 'tilts',
      label: '肩/髋/头倾角 (°)',
      unit: '°',
      series: [
        { key: 'shTilt', name: '双肩倾角', color: '#ffee58' },
        { key: 'hipTilt', name: '骨盆倾角', color: '#4fc3f7' },
        { key: 'headTilt', name: '头侧倾', color: '#ffab40' },
      ],
    },
    {
      id: 'trunk',
      label: '躯干侧移 (%髋宽)',
      unit: '%髋宽',
      series: [
        { key: 'trunkShift', name: '躯干侧移', color: '#69f0ae' },
      ],
    },
  ],
};

export function getChartGroups(mode) {
  return CHART_GROUPS[mode] || CHART_GROUPS.frontSquat;
}

/** 将视频安全 seek 到目标时间点，支持中断取消 */
function seekTo(video, targetTime, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const clamped = Math.max(0, Math.min(video.duration || 0, targetTime));
    if (Math.abs(video.currentTime - clamped) < 0.002 && video.readyState >= 2) {
      return resolve();
    }
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onErr);
      signal?.removeEventListener('abort', onAbort);
      err ? reject(err) : resolve();
    };
    const onSeeked = () => done(null);
    const onErr = () => done(new Error('视频解码定位失败'));
    const onAbort = () => done(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => done(null), 1500); // 防止部分移动端浏览器不触发 seeked 导致卡死
    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onErr, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      video.currentTime = clamped;
    } catch (e) {
      done(e);
    }
  });
}

/**
 * 按固定采样步长遍历整段视频并调用 PoseLandmarker.detectForVideo。
 * 严格使用外部传入的单调递增 getNextTs()，避免 seek 回退导致 MediaPipe VIDEO 模式报错。
 */
export async function scanVideo({
  video,
  landmarker,
  mode,
  interval = 0.15,
  filterMode = 'light',
  getNextTs,
  analyzeFn,
  onProgress,
  signal,
}) {
  if (!video?.duration || !Number.isFinite(video.duration) || video.duration <= 0) {
    throw new Error('请先导入有效视频');
  }
  if (!landmarker) throw new Error('姿态检测模型尚未就绪');

  const step = Math.max(0.05, Math.min(2, Number(interval) || 0.15));
  const dur = video.duration;
  const times = [];
  for (let t = 0; t < dur - 0.005; t += step) times.push(+t.toFixed(3));
  if (!times.length || dur - times[times.length - 1] > step * 0.35) {
    times.push(+Math.max(0, dur - 0.01).toFixed(3));
  }

  const wasPaused = video.paused;
  const origTime = video.currentTime;
  video.pause();

  const smoother = new PoseSmoother(filterMode, Math.max(0.45, step * 2.5));
  const samples = [];

  try {
    for (let i = 0; i < times.length; i++) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const t = times[i];
      await seekTo(video, t, signal);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const actualT = video.currentTime;
      const ts = getNextTs();
      let rawPose = null;
      try {
        const det = landmarker.detectForVideo(video, ts);
        rawPose = det.landmarks?.[0] || null;
      } catch (e) {
        console.warn('scan detect error', e);
      }
      const pose = rawPose ? smoother.apply(rawPose, actualT, true) : null;
      const res = pose && video.videoWidth ? analyzeFn(mode, pose, video.videoWidth, video.videoHeight) : null;
      const values = {};
      if (res) {
        for (const it of res.items) {
          values[it.key] = Number.isFinite(it.value) ? +it.value.toFixed(2) : null;
        }
      }
      samples.push({ t: +actualT.toFixed(3), values, detected: !!res });
      onProgress?.(i + 1, times.length, actualT);
      // 让出主线程以刷新进度条并响应取消点击
      await new Promise((r) => setTimeout(r, 0));
    }
  } finally {
    // 扫描结束或取消后恢复到原帧位置（仅在未报错的前提下尽力恢复）
    if (!signal?.aborted) {
      try { await seekTo(video, origTime); } catch { /* ignore */ }
    } else {
      try { video.currentTime = origTime; } catch { /* ignore */ }
    }
    if (!wasPaused) {
      // 保持暂停方便用户看曲线与跳帧，不强行自动恢复播放
    }
  }

  return {
    mode,
    duration: dur,
    interval: step,
    samples,
    extrema: findKeyExtrema(samples, mode),
  };
}

function bestBy(samples, scoreFn, pickMin = false) {
  let best = null;
  for (const s of samples) {
    const v = scoreFn(s.values);
    if (!Number.isFinite(v)) continue;
    if (!best || (pickMin ? v < best.score : v > best.score)) {
      best = { t: s.t, score: v, values: s.values };
    }
  }
  return best;
}

/** 按当前模式自动提取关键极值帧（深蹲最低点、左右差值最大帧、最大活动度帧等） */
export function findKeyExtrema(samples, mode) {
  const out = [];
  const push = (id, label, best, detailFn, groupId, color) => {
    if (!best) return;
    out.push({ id, label, t: best.t, detail: detailFn(best), groupId, color });
  };

  if (mode === 'frontSquat') {
    const lowest = bestBy(samples, (v) => {
      const a = v.kneeL, b = v.kneeR;
      if (Number.isFinite(a) && Number.isFinite(b)) return (a + b) / 2;
      return Number.isFinite(a) ? a : Number.isFinite(b) ? b : NaN;
    }, true);
    push('lowest', '深蹲最低点', lowest, (b) => {
      const p = [];
      if (Number.isFinite(b.values.kneeL)) p.push(`L ${b.values.kneeL.toFixed(1)}°`);
      if (Number.isFinite(b.values.kneeR)) p.push(`R ${b.values.kneeR.toFixed(1)}°`);
      return p.join(' / ');
    }, 'knees', '#00e5ff');

    const maxDiff = bestBy(samples, (v) => (
      Number.isFinite(v.kneeL) && Number.isFinite(v.kneeR) ? Math.abs(v.kneeL - v.kneeR) : NaN
    ), false);
    push('maxDiff', '左右差值最大帧', maxDiff, (b) => `Δ ${b.score.toFixed(1)}°（L ${b.values.kneeL.toFixed(0)}° / R ${b.values.kneeR.toFixed(0)}°）`, 'knees', '#ffab40');

    const maxValgus = bestBy(samples, (v) => {
      const a = v.fppaL, b = v.fppaR;
      if (Number.isFinite(a) && Number.isFinite(b)) return Math.max(a, b);
      return Number.isFinite(a) ? a : Number.isFinite(b) ? b : NaN;
    }, false);
    push('maxValgus', '最大膝内扣帧', maxValgus, (b) => `FPPA ${b.score.toFixed(1)}°`, 'fppa', '#ff5252');
  } else if (mode === 'sideSquat') {
    const lowest = bestBy(samples, (v) => v.kneeFlex ?? NaN, false);
    push('lowest', '深蹲最低点', lowest, (b) => `屈膝 ${b.score.toFixed(1)}°`, 'squat', '#00e5ff');

    const maxDiff = bestBy(samples, (v) => (
      Number.isFinite(v.trunk) && Number.isFinite(v.tibia) ? Math.abs(v.trunk - v.tibia) : NaN
    ), false);
    push('trunkDiff', '躯干-胫骨差最大帧', maxDiff, (b) => `差值 ${b.score.toFixed(1)}°（躯干 ${b.values.trunk.toFixed(0)}° / 胫骨 ${b.values.tibia.toFixed(0)}°）`, 'squat', '#ffee58');

    const maxRom = bestBy(samples, (v) => {
      const a = v.shL, b = v.shR;
      if (Number.isFinite(a) && Number.isFinite(b)) return Math.max(a, b);
      return Number.isFinite(a) ? a : Number.isFinite(b) ? b : NaN;
    }, false);
    push('maxRom', '最大肩活动度帧', maxRom, (b) => {
      const sd = Number.isFinite(b.values.shL) && (!Number.isFinite(b.values.shR) || b.values.shL >= b.values.shR) ? 'L' : 'R';
      return `${sd}肩 ROM ${b.score.toFixed(1)}°`;
    }, 'shoulder', '#4fc3f7');

    const shDiff = bestBy(samples, (v) => (
      Number.isFinite(v.shL) && Number.isFinite(v.shR) ? Math.abs(v.shL - v.shR) : NaN
    ), false);
    push('shDiff', '左右肩差值最大帧', shDiff, (b) => `Δ ${b.score.toFixed(1)}°（L ${b.values.shL.toFixed(0)}° / R ${b.values.shR.toFixed(0)}°）`, 'shoulder', '#ffab40');
  } else if (mode === 'sideStatic') {
    const maxHead = bestBy(samples, (v) => v.headFwd ?? NaN, false);
    push('maxHead', '最大头前引帧', maxHead, (b) => `头前引 ${b.score.toFixed(1)}°`, 'head', '#ff5252');

    const maxOff = bestBy(samples, (v) => {
      const vals = [v.earOff, v.shOff, v.hipOff].filter(Number.isFinite).map(Math.abs);
      return vals.length ? Math.max(...vals) : NaN;
    }, false);
    push('maxOff', '最大体段偏移帧', maxOff, (b) => `偏移 ${b.score.toFixed(1)}%H`, 'offsets', '#ffab40');
  } else if (mode === 'frontStatic') {
    const maxSh = bestBy(samples, (v) => v.shTilt ?? NaN, false);
    push('maxSh', '最大双肩倾角帧', maxSh, (b) => `双肩 ${b.score.toFixed(1)}°`, 'tilts', '#ffee58');

    const maxHip = bestBy(samples, (v) => v.hipTilt ?? NaN, false);
    push('maxHip', '最大骨盆倾角帧', maxHip, (b) => `骨盆 ${b.score.toFixed(1)}°`, 'tilts', '#4fc3f7');

    const maxShift = bestBy(samples, (v) => (Number.isFinite(v.trunkShift) ? Math.abs(v.trunkShift) : NaN), false);
    push('maxShift', '最大躯干侧移帧', maxShift, (b) => `${b.values.trunkShift.toFixed(1)}%髋宽`, 'trunk', '#69f0ae');
  }

  return out;
}

/**
 * 渲染纯内联 SVG 角度/偏移曲线（含坐标网格、图例、极值标注点、点击跳转坐标映射）。
 */
export function renderScanChartSVG(scan, groupId, activeTime = null) {
  const groups = getChartGroups(scan.mode);
  const group = groups.find((g) => g.id === groupId) || groups[0];
  const samples = scan.samples || [];
  const W = 600, H = 220;
  const pad = { l: 46, r: 16, t: 18, b: 30 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;

  const allVals = [];
  for (const s of samples) {
    for (const sr of group.series) {
      const v = s.values?.[sr.key];
      if (Number.isFinite(v)) allVals.push(v);
    }
  }
  if (!samples.length || !allVals.length) {
    return `<div class="chart-empty muted">当前曲线分组暂无有效检测数据（请确认对应部位清晰入镜）。</div>`;
  }

  let yMin = Math.min(...allVals);
  let yMax = Math.max(...allVals);
  const span = Math.max(4, yMax - yMin);
  yMin = Math.floor((yMin - span * 0.12) * 2) / 2;
  yMax = Math.ceil((yMax + span * 0.12) * 2) / 2;
  const maxT = Math.max(0.01, scan.duration || samples[samples.length - 1].t || 1);

  const sx = (t) => pad.l + (Math.max(0, Math.min(maxT, t)) / maxT) * plotW;
  const sy = (v) => pad.t + plotH - ((v - yMin) / (yMax - yMin)) * plotH;

  // Y 轴网格与刻度（4段）
  const yGrid = [];
  for (let i = 0; i <= 4; i++) {
    const val = yMin + ((yMax - yMin) * i) / 4;
    const y = sy(val).toFixed(1);
    yGrid.push(`<line x1="${pad.l}" y1="${y}" x2="${W - pad.r}" y2="${y}" stroke="rgba(255,255,255,.1)" stroke-width="1"/>`);
    yGrid.push(`<text x="${pad.l - 6}" y="${(+y + 3.5).toFixed(1)}" text-anchor="end" fill="#8d99a8" font-size="10">${val.toFixed(0)}</text>`);
  }
  if (yMin < 0 && yMax > 0) {
    const y0 = sy(0).toFixed(1);
    yGrid.push(`<line x1="${pad.l}" y1="${y0}" x2="${W - pad.r}" y2="${y0}" stroke="rgba(255,255,255,.28)" stroke-dasharray="4 3" stroke-width="1"/>`);
  }

  // X 轴时间刻度（4段）
  const xGrid = [];
  for (let i = 0; i <= 4; i++) {
    const t = (maxT * i) / 4;
    const x = sx(t).toFixed(1);
    xGrid.push(`<line x1="${x}" y1="${pad.t}" x2="${x}" y2="${pad.t + plotH}" stroke="rgba(255,255,255,.06)" stroke-width="1"/>`);
    xGrid.push(`<text x="${x}" y="${H - 8}" text-anchor="middle" fill="#8d99a8" font-size="10">${fmtTime(t)}</text>`);
  }

  // 折线路径（遇到 null/NaN 自动断开分段）+ 可点击采样点
  const paths = [];
  const dots = [];
  for (const sr of group.series) {
    let d = '';
    let drawing = false;
    for (const s of samples) {
      const v = s.values?.[sr.key];
      if (!Number.isFinite(v)) {
        drawing = false;
        continue;
      }
      const x = sx(s.t).toFixed(1);
      const y = sy(v).toFixed(1);
      d += `${drawing ? 'L' : 'M'}${x},${y} `;
      drawing = true;
      dots.push(`<circle cx="${x}" cy="${y}" r="3.2" fill="${sr.color}" fill-opacity="0.72" class="chart-pt" data-time="${s.t}"><title>${esc(sr.name)} @ ${fmtTime(s.t)}: ${v.toFixed(1)}${esc(group.unit)}</title></circle>`);
    }
    if (d) paths.push(`<path d="${d.trim()}" fill="none" stroke="${sr.color}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>`);
  }

  // 极值帧垂直虚线与高亮圆点
  const pins = [];
  const groupExtrema = (scan.extrema || []).filter((ex) => ex.groupId === group.id);
  for (const ex of groupExtrema) {
    const x = sx(ex.t).toFixed(1);
    pins.push(`<line x1="${x}" y1="${pad.t}" x2="${x}" y2="${pad.t + plotH}" stroke="${ex.color}" stroke-width="1.4" stroke-dasharray="4 3" opacity="0.8"/>`);
    pins.push(`<circle cx="${x}" cy="${pad.t + 6}" r="5" fill="${ex.color}" stroke="#07090c" stroke-width="1.5" class="chart-pt" data-time="${ex.t}"><title>${esc(ex.label)} @ ${fmtTime(ex.t)} · ${esc(ex.detail)}</title></circle>`);
  }

  // 当前播放时间游标
  const cursor = Number.isFinite(activeTime)
    ? `<line x1="${sx(activeTime).toFixed(1)}" y1="${pad.t}" x2="${sx(activeTime).toFixed(1)}" y2="${pad.t + plotH}" stroke="#ffffff" stroke-width="1.2" opacity="0.75"/>`
    : '';

  const legend = group.series.map((sr) => `<span class="chart-leg"><i style="background:${sr.color}"></i>${esc(sr.name)}</span>`).join('')
    + `<span class="muted small">单位：${esc(group.unit)} · 点击曲线或极值可跳帧</span>`;

  return `<div class="chart-legend">${legend}</div>
  <svg class="chart-svg" viewBox="0 0 ${W} ${H}" data-max-t="${maxT}" data-pad-l="${pad.l}" data-plot-w="${plotW}" role="img" aria-label="${esc(group.label)}">
    <rect x="${pad.l}" y="${pad.t}" width="${plotW}" height="${plotH}" fill="#080c11" rx="4"/>
    ${yGrid.join('')}
    ${xGrid.join('')}
    ${pins.join('')}
    ${paths.join('')}
    ${dots.join('')}
    ${cursor}
  </svg>`;
}

/** 渲染关键极值帧跳转标签 */
export function renderExtremaHTML(extrema) {
  if (!extrema?.length) return '<p class="muted small">未检测到足够的有效帧以提取极值。</p>';
  return `<div class="extrema-list">${extrema.map((ex) => `
    <button type="button" class="extrema-btn" data-time="${ex.t}" data-group="${esc(ex.groupId)}">
      <span class="ex-dot" style="background:${ex.color}"></span>
      <span class="ex-body"><b>${esc(ex.label)}</b><small>${fmtTime(ex.t)} · ${esc(ex.detail)}</small></span>
    </button>`).join('')}</div>`;
}
