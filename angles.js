// angles.js — 体态/动作角度计算与叠加绘制（纯函数，无依赖）
// 坐标约定：MediaPipe 归一化坐标 (0..1) 先乘以 videoWidth/videoHeight 换算为视频像素，
// 保证横/竖屏下角度不受宽高比失真影响；绘制时再映射到画布中的视频内容矩形。
// 左/右 均指受试者解剖学左右（MediaPipe 奇数索引 = 左）。

export const MODES = [
  { id: 'sideStatic', zh: '侧面静态', en: 'Side Static' },
  { id: 'frontStatic', zh: '正面静态', en: 'Front Static' },
  { id: 'frontSquat', zh: '正面深蹲', en: 'Front Squat' },
  { id: 'sideSquat', zh: '侧面深蹲/肩外展', en: 'Side Squat / Shoulder' },
];

export const C = { L: '#4fc3f7', R: '#ffab40', ref: '#00e5ff', main: '#ffee58', warn: '#ff5252', ok: '#69f0ae', bone: 'rgba(255,255,255,.6)' };

const CONN = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28], [27, 29], [29, 31], [27, 31], [28, 30], [30, 32], [28, 32], [7, 11], [8, 12]];
const JOINTS = [0, 7, 8, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 31, 32];
const VIS = 0.4;
const CONF_LOW = 0.5;
const CONF_MIN = 0.15;

const deg = (r) => (r * 180) / Math.PI;
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, v: Math.min(a.v, b.v), conf: Math.min(a.conf, b.conf) });
const toPx = (lm, w, h) => lm.map((q) => {
  const v = q.visibility ?? 1;
  const pr = q.presence ?? 1;
  return { x: q.x * w, y: q.y * h, nx: q.x, ny: q.y, v, pr, conf: Math.min(v, pr) };
});
const vis = (...pts) => pts.every((q) => q && q.conf > VIS);
const lowConf = (...pts) => pts.some((q) => !q || q.conf < CONF_LOW);
const outOfFrame = (q) => !q || q.nx < 0.015 || q.nx > 0.985 || q.ny < 0.015 || q.ny > 0.985;
const cleanZero = (v, d = 1) => (Number.isFinite(v) && Math.abs(v) < 0.5 * 10 ** -d ? 0 : v);

function detectFramingAlerts(mode, p, side, { narrowHip = false } = {}) {
  const alerts = [];
  const add = (msg) => { if (!alerts.includes(msg)) alerts.push(msg); };
  const bad = (...ids) => ids.some((i) => !p[i] || p[i].conf < CONF_LOW || outOfFrame(p[i]));
  const clipped = (...ids) => ids.some((i) => outOfFrame(p[i]));

  if (mode === 'sideStatic') {
    const ids = side === 'L' ? { ear: 7, sh: 11, hip: 23, kn: 25, an: 27 } : { ear: 8, sh: 12, hip: 24, kn: 26, an: 28 };
    if (bad(ids.kn, ids.an)) add(clipped(ids.kn, ids.an) ? '膝/踝未入镜，请退后拍全身' : '膝/踝置信度低或被遮挡');
    if (bad(ids.ear, ids.sh, ids.hip)) add('侧视部分遮挡，建议调整机位');
  } else if (mode === 'frontStatic') {
    if (narrowHip) add('躯干偏侧或髋宽过小，请正对机位');
    if (bad(11, 12, 23, 24)) add('肩/髋部分遮挡或置信度偏低');
    if (bad(7, 8)) add('头部/耳部未清晰入镜');
  } else if (mode === 'frontSquat') {
    if (bad(25, 26, 27, 28)) add(clipped(25, 26, 27, 28) ? '膝/踝未入镜，请退后拍全身' : '膝/踝被遮挡或置信度偏低');
    if (narrowHip || bad(23, 24)) add('髋部遮挡或未正对机位');
  } else if (mode === 'sideSquat') {
    const ids = side === 'L' ? { sh: 11, hip: 23, kn: 25, an: 27 } : { sh: 12, hip: 24, kn: 26, an: 28 };
    if (bad(ids.kn, ids.an)) add(clipped(ids.kn, ids.an) ? '膝/踝未入镜，请退后拍全身' : '膝/踝被遮挡或置信度偏低');
    if (bad(ids.sh, ids.hip)) add('侧视部分遮挡，建议调整机位');
  }
  return alerts.slice(0, 2);
}

/** 安全百分比计算：分母过小或结果超出合理生理范围时返回 NaN，避免极端噪点污染统计 */
function safePct(num, denom, minDenom, maxAbs = 150) {
  if (!Number.isFinite(num) || !Number.isFinite(denom) || Math.abs(denom) < minDenom) return NaN;
  const v = (num / denom) * 100;
  return Number.isFinite(v) && Math.abs(v) <= maxAbs ? v : NaN;
}

/** 三点夹角 ∠ABC（度） */
export function angle3(a, b, c) {
  const x1 = a.x - b.x, y1 = a.y - b.y, x2 = c.x - b.x, y2 = c.y - b.y;
  const d = Math.hypot(x1, y1) * Math.hypot(x2, y2);
  return d ? deg(Math.acos(Math.max(-1, Math.min(1, (x1 * x2 + y1 * y2) / d)))) : NaN;
}
/** 线段（lower→upper）与铅垂线夹角，0 = 竖直 */
const fromVertical = (upper, lower) => deg(Math.atan2(Math.abs(upper.x - lower.x), lower.y - upper.y));
/** 两点连线与水平线夹角 0..90 */
const tilt = (a, b) => deg(Math.atan2(Math.abs(a.y - b.y), Math.abs(a.x - b.x)));
const safeTilt = (a, b, minSpan) => (vis(a, b) && Math.hypot(a.x - b.x, a.y - b.y) >= minSpan ? tilt(a, b) : NaN);
const higher = (l, r) => (l.y < r.y ? '左高 L↑' : '右高 R↑');
const tiltNote = (t, l, r) => (!Number.isFinite(t) ? '' : t < 0.2 ? '水平' : higher(l, r));
const dirNote = (v, pos, neg, zero = '居中', eps = 0.5) => (!Number.isFinite(v) ? '' : Math.abs(v) < eps ? zero : (v > 0 ? pos : neg));

const item = (key, zh, en, value, unit = '°', o = {}) => ({ key, zh, en, value, unit, digits: o.digits ?? 1, note: o.note || '', warn: Number.isFinite(value) && !!o.warn });

export function fmtItem(it) {
  if (!Number.isFinite(it.value)) return '—';
  const d = it.digits ?? 1;
  return `${cleanZero(it.value, d).toFixed(d)}${it.unit}${it.note ? ' ' + it.note : ''}`;
}

function pickSide(p) {
  const sum = (ids) => ids.reduce((a, i) => a + p[i].v, 0);
  return sum([7, 11, 23, 25, 27]) >= sum([8, 12, 24, 26, 28])
    ? { side: 'L', ear: 7, sh: 11, el: 13, wr: 15, hip: 23, kn: 25, an: 27 }
    : { side: 'R', ear: 8, sh: 12, el: 14, wr: 16, hip: 24, kn: 26, an: 28 };
}

/**
 * 计算指定模式的指标与参考几何。
 * @returns {{mode, side?, hint, items, lines, labels}} 几何坐标单位均为视频像素
 */
export function analyze(mode, lm, w, h) {
  const p = toPx(lm, w, h);
  const lines = [], labels = [];
  const L = (a, b, color, o = {}) => lines.push({
    a, b, color, dash: !!o.dash, w: o.w,
    lowConf: o.lowConf ?? ((a.conf !== undefined && a.conf < CONF_LOW) || (b.conf !== undefined && b.conf < CONF_LOW)),
  });
  const T = (at, text, color = C.main) => labels.push({ at, text, color });
  let items = [], hint = '', side, narrowHip = false;

  if (mode === 'sideStatic') {
    const s = pickSide(p); side = s.side;
    const ear = p[s.ear], sh = p[s.sh], hip = p[s.hip], kn = p[s.kn], an = p[s.an];
    const dir = Math.sign(p[0].x - ear.x) || 1; // 面朝方向（鼻在耳前）
    const H = an.y - ear.y;
    const minH = Math.max(24, h * 0.12);
    const off = (q) => (vis(q, ear, an) && H >= minH ? safePct((q.x - an.x) * dir, H, minH, 150) : NaN);
    const hf = vis(ear, sh) && Math.hypot(ear.x - sh.x, ear.y - sh.y) >= 8
      ? deg(Math.atan2((ear.x - sh.x) * dir, sh.y - ear.y))
      : NaN;
    const earOff = off(ear), shOff = off(sh), hipOff = off(hip), knOff = off(kn);
    items = [
      item('headFwd', '头前引角', 'Head Fwd', hf, '°', { warn: hf > 15 }),
      item('cva', '颅椎角≈', 'CVA approx', Number.isFinite(hf) ? 90 - hf : NaN, '°', { warn: 90 - hf < 50 }),
      item('earOff', '耳偏移', 'Ear offset', earOff, '%H', { warn: Math.abs(earOff) > 6 }),
      item('shOff', '肩偏移', 'Shoulder offset', shOff, '%H', { warn: Math.abs(shOff) > 5 }),
      item('hipOff', '髋偏移', 'Hip offset', hipOff, '%H', { warn: Math.abs(hipOff) > 5 }),
      item('knOff', '膝偏移', 'Knee offset', knOff, '%H', { warn: Math.abs(knOff) > 4 }),
    ];
    hint = `观测侧 ${s.side}｜偏移以外踝铅垂线为基准，正值=前方 (+ anterior)，%H=占耳-踝高度百分比；颅椎角以肩峰近似 C7。`;
    L({ x: an.x, y: 0 }, an, C.ref, { dash: true });
    L(ear, sh, C.main); L(sh, hip, C.main); L(hip, kn, C.main); L(kn, an, C.main);
    for (const q of [ear, sh, hip, kn]) L(q, { x: an.x, y: q.y }, C.ref, { w: 1.5 });
    L(sh, { x: sh.x, y: ear.y - (sh.y - ear.y) * 0.3 }, C.ok, { dash: true, w: 2 });
    if (Number.isFinite(hf)) T(ear, `头前引 Head ${hf.toFixed(1)}°`, hf > 15 ? C.warn : C.main);
    if (Number.isFinite(shOff)) T(sh, `肩 Sh ${cleanZero(shOff).toFixed(1)}%H`, C.ref);
    if (Number.isFinite(hipOff)) T(hip, `髋 Hip ${cleanZero(hipOff).toFixed(1)}%H`, C.ref);
    if (Number.isFinite(knOff)) T(kn, `膝 Knee ${cleanZero(knOff).toFixed(1)}%H`, C.ref);
  }

  else if (mode === 'frontStatic') {
    const ls = p[11], rs = p[12], lh = p[23], rh = p[24], le = p[7], re = p[8];
    const minSpan = Math.max(10, Math.min(w, h) * 0.02);
    const st = safeTilt(ls, rs, minSpan);
    const ht = safeTilt(lh, rh, minSpan);
    const et = safeTilt(le, re, minSpan * 0.7);
    const ms = mid(ls, rs), mh = mid(lh, rh);
    const hipDx = lh.x - rh.x, hipW = Math.abs(hipDx);
    const shW = Math.abs(ls.x - rs.x);
    const torsoH = Math.hypot(ms.x - mh.x, ms.y - mh.y);
    // 防止转身/遮挡瞬间左右髋水平间距趋近于 0 导致躯干侧移百分比爆炸
    const minHipW = Math.max(12, torsoH * 0.12, shW * 0.18, Math.min(w, h) * 0.025);
    narrowHip = vis(lh, rh) && hipW < minHipW;
    const sg = Math.sign(hipDx) || 1;
    const shift = vis(ls, rs, lh, rh) ? safePct((ms.x - mh.x) * sg, hipW, minHipW, 150) : NaN;
    items = [
      item('shTilt', '双肩倾角', 'Shoulder tilt', st, '°', { note: tiltNote(st, ls, rs), warn: st > 3 }),
      item('hipTilt', '骨盆倾角', 'Pelvic tilt', ht, '°', { note: tiltNote(ht, lh, rh), warn: ht > 3 }),
      item('headTilt', '头侧倾', 'Head tilt', et, '°', { note: tiltNote(et, le, re), warn: et > 4 }),
      item('trunkShift', '躯干侧移', 'Trunk shift', shift, '%髋宽', { note: dirNote(shift, '偏左 L', '偏右 R'), warn: Math.abs(shift) > 10 }),
    ];
    hint = '倾角为连线与水平线夹角；躯干侧移=肩中点相对髋中点的水平偏移（占髋宽%，正=偏左/负=偏右；髋宽过小或遮挡时显示 —）。拍摄需正对机位、相机水平。';
    const ext = Math.abs(ls.x - rs.x) * 0.35;
    for (const [a, b, m] of [[ls, rs, ms], [lh, rh, mh]]) {
      if (!vis(a, b)) continue;
      L(a, b, C.main, { w: 4 });
      L({ x: Math.min(a.x, b.x) - ext, y: m.y }, { x: Math.max(a.x, b.x) + ext, y: m.y }, C.ref, { dash: true, w: 2 });
    }
    if (vis(lh, rh)) L({ x: mh.x, y: 0 }, { x: mh.x, y: h }, C.ok, { dash: true, w: 2 });
    if (Number.isFinite(st)) T(ms, `肩 Sh ${st.toFixed(1)}° ${tiltNote(st, ls, rs)}`, st > 3 ? C.warn : C.main);
    if (Number.isFinite(ht)) T(mh, `髋 Hip ${ht.toFixed(1)}° ${tiltNote(ht, lh, rh)}`, ht > 3 ? C.warn : C.main);
  }

  else if (mode === 'frontSquat') {
    const lh = p[23], rh = p[24], la = p[27], ra = p[28];
    const hipDx = lh.x - rh.x, hipW = Math.abs(hipDx);
    const sg = Math.sign(hipDx) || 1; // +x 指向受试者左侧
    const hc = mid(lh, rh), ac = mid(la, ra);
    const minSpan = Math.max(10, Math.min(w, h) * 0.02);
    const minLeg = Math.max(16, Math.min(w, h) * 0.04);
    const res = {};
    for (const [sd, hi, ki, ai] of [['L', 23, 25, 27], ['R', 24, 26, 28]]) {
      const H = p[hi], K = p[ki], A = p[ai];
      const dx = A.x - H.x, dy = A.y - H.y, len = Math.hypot(dx, dy);
      let ang = NaN, fppa = NaN, dev = NaN;
      if (vis(H, K, A) && len >= minLeg) {
        ang = angle3(H, K, A);
        const medial = sd === 'L' ? -sg : sg;
        const t = ((K.x - H.x) * dx + (K.y - H.y) * dy) / (len * len);
        const devPx = (K.x - (H.x + t * dx)) * medial;
        dev = safePct(devPx, len, minLeg, 100);
        fppa = Number.isFinite(ang) ? (180 - ang) * (devPx >= 0 ? 1 : -1) : NaN; // + = 内扣 valgus
      }
      res[sd] = { ang, fppa, dev };
      const col = sd === 'L' ? C.L : C.R;
      if (vis(H, K, A)) {
        L(H, A, C.ref, { dash: true, w: 2 });
        L(H, K, fppa > 10 ? C.warn : col, { w: 4 }); L(K, A, fppa > 10 ? C.warn : col, { w: 4 });
        if (Number.isFinite(ang) && Number.isFinite(fppa)) {
          T(K, `${sd} ${ang.toFixed(0)}° 内扣 ${fppa.toFixed(0)}°`, fppa > 10 ? C.warn : col);
        }
      }
    }
    const minHipW = Math.max(12, Math.abs(ac.y - hc.y) * 0.1, Math.min(w, h) * 0.025);
    narrowHip = vis(lh, rh) && hipW < minHipW;
    const shift = vis(lh, rh, la, ra) ? safePct((hc.x - ac.x) * sg, hipW, minHipW, 150) : NaN;
    const ht = safeTilt(lh, rh, minSpan);
    items = [
      item('kneeL', '左膝角', 'L knee', res.L.ang),
      item('kneeR', '右膝角', 'R knee', res.R.ang),
      item('fppaL', '左膝内扣', 'L valgus FPPA', res.L.fppa, '°', { warn: res.L.fppa > 10 }),
      item('fppaR', '右膝内扣', 'R valgus FPPA', res.R.fppa, '°', { warn: res.R.fppa > 10 }),
      item('devL', '左膝内移', 'L knee medial', res.L.dev, '%', { warn: res.L.dev > 8 }),
      item('devR', '右膝内移', 'R knee medial', res.R.dev, '%', { warn: res.R.dev > 8 }),
      item('shift', '重心侧移', 'Lateral shift', shift, '%髋宽', { note: dirNote(shift, '偏左 L', '偏右 R'), warn: Math.abs(shift) > 15 }),
      item('hipTilt', '骨盆倾角', 'Pelvic tilt', ht, '°', { note: tiltNote(ht, lh, rh), warn: ht > 4 }),
    ];
    hint = '膝角=髋-膝-踝夹角(180°=伸直)；内扣FPPA 正值=膝内扣/负值=外翻；内移=膝偏离髋-踝连线占腿长%；侧移=髋中点相对双踝中点（占髋宽%）。看 min/max 追踪最深蹲位。';
    if (vis(lh, rh, la, ra)) {
      L({ x: ac.x, y: hc.y - Math.abs(ac.y - hc.y) * 0.2 }, { x: ac.x, y: ac.y }, C.ok, { dash: true, w: 2 });
      L(hc, { x: ac.x, y: hc.y }, Math.abs(shift) > 15 ? C.warn : C.ok, { w: 3 });
    }
  }

  else if (mode === 'sideSquat') {
    const s = pickSide(p); side = s.side;
    const sh = p[s.sh], hip = p[s.hip], kn = p[s.kn], an = p[s.an];
    const trunk = vis(sh, hip) ? fromVertical(sh, hip) : NaN;
    const tibia = vis(kn, an) ? fromVertical(kn, an) : NaN;
    const diff = Number.isFinite(trunk) && Number.isFinite(tibia) ? trunk - tibia : NaN;
    const kneeFlex = vis(hip, kn, an) ? 180 - angle3(hip, kn, an) : NaN;
    const hipAng = vis(sh, hip, kn) ? angle3(sh, hip, kn) : NaN;
    const shAng = (hi, si, ei) => (p[si].conf > 0.3 && p[ei].conf > 0.3 && p[hi].conf > 0.3 ? angle3(p[hi], p[si], p[ei]) : NaN);
    const shL = shAng(23, 11, 13), shR = shAng(24, 12, 14);
    items = [
      item('trunk', '躯干前倾', 'Trunk lean', trunk),
      item('tibia', '胫骨前倾', 'Tibia angle', tibia),
      item('diff', '躯干-胫骨差', 'Trunk−Tibia', diff, '°', { note: dirNote(diff, '躯干更倾', '胫骨更倾', '接近平行', 1), warn: Math.abs(diff) > 15 }),
      item('kneeFlex', '屈膝角', 'Knee flex', kneeFlex),
      item('hipAng', '髋角', 'Hip angle', hipAng),
      item('shL', '左肩角', 'L shoulder', shL),
      item('shR', '右肩角', 'R shoulder', shR),
    ];
    hint = `观测侧 ${s.side}｜前倾角均相对铅垂线；躯干与胫骨大致平行为常见目标；肩角=髋-肩-肘夹角（肩外展/前屈，正面拍外展更准）。`;
    const up = Math.abs(sh.y - hip.y) * 0.9;
    L(hip, { x: hip.x, y: hip.y - up }, C.ref, { dash: true, w: 2 });
    L(an, { x: an.x, y: an.y - up }, C.ref, { dash: true, w: 2 });
    L(hip, sh, C.main, { w: 4 }); L(an, kn, C.ok, { w: 4 }); L(hip, kn, C.bone, { w: 3 });
    if (Number.isFinite(trunk)) T(hip, `躯干 Trunk ${trunk.toFixed(0)}°`, C.main);
    if (Number.isFinite(tibia)) T(an, `胫骨 Tibia ${tibia.toFixed(0)}°`, C.ok);
    if (Number.isFinite(kneeFlex)) T(kn, `屈膝 ${kneeFlex.toFixed(0)}°`, C.ref);
    for (const [sd, si, ei, wi, v] of [['L', 11, 13, 15, shL], ['R', 12, 14, 16, shR]]) {
      if (!Number.isFinite(v)) continue;
      const col = sd === 'L' ? C.L : C.R;
      L(p[si], p[ei], col, { w: 4 }); L(p[ei], p[wi], col, { w: 3 });
      T(p[si], `${sd}肩 ${v.toFixed(0)}°`, col);
    }
  }
  const alerts = detectFramingAlerts(mode, p, side, { narrowHip });
  return { mode, side, hint, items, lines, labels, alerts };
}

/** 统计追踪：每个指标的 min / max / avg，用于趋势与最深位判断 */
export class StatsTracker {
  constructor() { this.reset(); }
  reset() { this.m = new Map(); }
  push(res) {
    for (const it of res.items) {
      if (!Number.isFinite(it.value)) continue;
      let s = this.m.get(it.key);
      if (!s) this.m.set(it.key, (s = { min: Infinity, max: -Infinity, sum: 0, n: 0 }));
      s.min = Math.min(s.min, it.value); s.max = Math.max(s.max, it.value); s.sum += it.value; s.n++;
    }
  }
  get(k) { return this.m.get(k); }
  summary() {
    const o = {};
    for (const [k, s] of this.m) o[k] = { min: +s.min.toFixed(1), max: +s.max.toFixed(1), avg: +(s.sum / s.n).toFixed(1), n: s.n };
    return o;
  }
}

function pill(ctx, x, y, text, color, s, maxX) {
  const w = ctx.measureText(text).width + 10 * s, hh = 20 * s;
  const bx = Math.max(2, Math.min(x, maxX - w - 2));
  ctx.fillStyle = 'rgba(0,0,0,.68)';
  if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(bx, y - hh / 2, w, hh, 5 * s); ctx.fill(); } else ctx.fillRect(bx, y - hh / 2, w, hh);
  ctx.fillStyle = color; ctx.fillText(text, bx + 5 * s, y);
}

/**
 * 绘制骨骼 + 模式参考线 + 角度标签 + 低置信度虚线与角落机位提醒。
 * @param rect 视频内容在画布中的矩形（已含 DPR）；s 线宽/字号缩放
 * @param summary 为 true 时左上角叠加完整指标面板（用于定格导出图）
 */
export function drawOverlay(ctx, res, lm, vw, vh, rect, s, summary = false, title = '') {
  const X = (x) => rect.x + (x * rect.w) / vw, Y = (y) => rect.y + (y * rect.h) / vh;
  const p = toPx(lm, vw, vh);
  ctx.save();
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';

  // 1) 高置信度骨骼（实线）
  ctx.strokeStyle = C.bone; ctx.lineWidth = 2 * s; ctx.setLineDash([]); ctx.beginPath();
  for (const [i, j] of CONN) {
    if (p[i].conf >= CONF_LOW && p[j].conf >= CONF_LOW) {
      ctx.moveTo(X(p[i].x), Y(p[i].y)); ctx.lineTo(X(p[j].x), Y(p[j].y));
    }
  }
  ctx.stroke();

  // 2) 低置信度骨骼（< 0.5 且 >= 0.15：半透明虚线）
  ctx.save();
  ctx.strokeStyle = 'rgba(255,255,255,.32)'; ctx.lineWidth = 1.8 * s; ctx.setLineDash([5 * s, 5 * s]); ctx.beginPath();
  for (const [i, j] of CONN) {
    const low = p[i].conf < CONF_LOW || p[j].conf < CONF_LOW;
    if (low && p[i].conf >= CONF_MIN && p[j].conf >= CONF_MIN) {
      ctx.moveTo(X(p[i].x), Y(p[i].y)); ctx.lineTo(X(p[j].x), Y(p[j].y));
    }
  }
  ctx.stroke();
  ctx.restore();

  // 3) 模式测量参考线
  for (const l of res.lines) {
    ctx.save();
    if (l.lowConf) {
      ctx.globalAlpha = 0.4;
      ctx.setLineDash([5 * s, 5 * s]);
    } else {
      ctx.setLineDash(l.dash ? [7 * s, 6 * s] : []);
    }
    ctx.strokeStyle = l.color; ctx.lineWidth = (l.w ?? 3) * s;
    ctx.beginPath(); ctx.moveTo(X(l.a.x), Y(l.a.y)); ctx.lineTo(X(l.b.x), Y(l.b.y)); ctx.stroke();
    ctx.restore();
  }

  // 4) 关节点（>= 0.5 实心圆；< 0.5 且 >= 0.15 半透明虚线圈）
  ctx.setLineDash([]);
  for (const i of JOINTS) {
    if (p[i].conf < CONF_MIN) continue;
    const col = i === 0 ? '#fff' : i % 2 ? C.L : C.R;
    const cx = X(p[i].x), cy = Y(p[i].y);
    if (p[i].conf >= CONF_LOW) {
      ctx.fillStyle = col;
      ctx.beginPath(); ctx.arc(cx, cy, 4 * s, 0, Math.PI * 2); ctx.fill();
    } else {
      ctx.save();
      ctx.globalAlpha = 0.38;
      ctx.fillStyle = col;
      ctx.beginPath(); ctx.arc(cx, cy, 3.5 * s, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = 1.4 * s; ctx.setLineDash([2.5 * s, 2.5 * s]);
      ctx.beginPath(); ctx.arc(cx, cy, 5.5 * s, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }
  }

  // 5) 角度标签
  ctx.font = `600 ${13 * s}px system-ui,-apple-system,"PingFang SC",sans-serif`;
  ctx.textBaseline = 'middle';
  const maxX = rect.x + rect.w;
  for (const t of res.labels) pill(ctx, X(t.at.x) + 10 * s, Y(t.at.y) - 14 * s, t.text, t.color, s, maxX);

  // 6) 右上角简短中文机位/置信度提醒
  if (res.alerts?.length) {
    ctx.font = `600 ${11.5 * s}px system-ui,-apple-system,"PingFang SC",sans-serif`;
    const hh = 20 * s;
    res.alerts.forEach((msg, idx) => {
      const txt = `⚠ ${msg}`;
      const bw = ctx.measureText(txt).width + 12 * s;
      const bx = Math.max(rect.x + 6 * s, rect.x + rect.w - bw - 8 * s);
      const by = rect.y + 8 * s + idx * (hh + 5 * s);
      ctx.fillStyle = 'rgba(26,18,6,.78)';
      if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(bx, by, bw, hh, 5 * s); ctx.fill(); } else ctx.fillRect(bx, by, bw, hh);
      ctx.strokeStyle = 'rgba(255,214,0,.55)'; ctx.lineWidth = 1 * s; ctx.stroke();
      ctx.fillStyle = '#ffd600';
      ctx.fillText(txt, bx + 6 * s, by + hh / 2);
    });
  }

  if (summary) {
    const rows = [title, ...res.items.map((it) => `${it.zh} ${it.en}: ${fmtItem(it)}`)].filter(Boolean);
    ctx.font = `600 ${12 * s}px system-ui,-apple-system,"PingFang SC",sans-serif`;
    const lh = 17 * s, w = Math.max(...rows.map((r) => ctx.measureText(r).width)) + 14 * s;
    ctx.fillStyle = 'rgba(0,0,0,.66)'; ctx.fillRect(rect.x + 6 * s, rect.y + 6 * s, w, rows.length * lh + 8 * s);
    rows.forEach((r, i) => {
      ctx.fillStyle = i === 0 ? C.ref : res.items[i - 1]?.warn ? C.warn : '#fff';
      ctx.fillText(r, rect.x + 13 * s, rect.y + 10 * s + lh * (i + 0.5));
    });
  }
  ctx.restore();
}

/** 机位参考十字线 + 三分线 */
export function drawCrosshair(ctx, rect, s) {
  ctx.save();
  ctx.strokeStyle = 'rgba(255,255,255,.22)'; ctx.lineWidth = 1 * s; ctx.beginPath();
  for (const f of [1 / 3, 2 / 3]) {
    ctx.moveTo(rect.x + rect.w * f, rect.y); ctx.lineTo(rect.x + rect.w * f, rect.y + rect.h);
    ctx.moveTo(rect.x, rect.y + rect.h * f); ctx.lineTo(rect.x + rect.w, rect.y + rect.h * f);
  }
  ctx.stroke();
  ctx.strokeStyle = 'rgba(105,240,174,.85)'; ctx.lineWidth = 1.5 * s; ctx.setLineDash([8 * s, 6 * s]); ctx.beginPath();
  const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
  ctx.moveTo(cx, rect.y); ctx.lineTo(cx, rect.y + rect.h); ctx.moveTo(rect.x, cy); ctx.lineTo(rect.x + rect.w, cy);
  ctx.stroke(); ctx.setLineDash([]);
  ctx.beginPath(); ctx.arc(cx, cy, 10 * s, 0, Math.PI * 2); ctx.stroke();
  ctx.restore();
}
