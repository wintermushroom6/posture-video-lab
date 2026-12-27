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

const deg = (r) => (r * 180) / Math.PI;
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, v: Math.min(a.v, b.v) });
const toPx = (lm, w, h) => lm.map((q) => ({ x: q.x * w, y: q.y * h, v: q.visibility ?? 1 }));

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
const higher = (l, r) => (l.y < r.y ? '左高 L↑' : '右高 R↑');

const item = (key, zh, en, value, unit = '°', o = {}) => ({ key, zh, en, value, unit, digits: o.digits ?? 1, note: o.note || '', warn: !!o.warn });

export function fmtItem(it) {
  return Number.isFinite(it.value) ? `${it.value.toFixed(it.digits)}${it.unit}${it.note ? ' ' + it.note : ''}` : '—';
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
  const L = (a, b, color, o = {}) => lines.push({ a, b, color, dash: !!o.dash, w: o.w });
  const T = (at, text, color = C.main) => labels.push({ at, text, color });
  let items = [], hint = '', side;

  if (mode === 'sideStatic') {
    const s = pickSide(p); side = s.side;
    const ear = p[s.ear], sh = p[s.sh], hip = p[s.hip], kn = p[s.kn], an = p[s.an];
    const dir = Math.sign(p[0].x - ear.x) || 1; // 面朝方向（鼻在耳前）
    const H = Math.max(1, an.y - ear.y);
    const off = (q) => ((q.x - an.x) * dir / H) * 100;
    const hf = deg(Math.atan2((ear.x - sh.x) * dir, sh.y - ear.y));
    items = [
      item('headFwd', '头前引角', 'Head Fwd', hf, '°', { warn: hf > 15 }),
      item('cva', '颅椎角≈', 'CVA approx', 90 - hf, '°', { warn: 90 - hf < 50 }),
      item('earOff', '耳偏移', 'Ear offset', off(ear), '%H', { warn: Math.abs(off(ear)) > 6 }),
      item('shOff', '肩偏移', 'Shoulder offset', off(sh), '%H', { warn: Math.abs(off(sh)) > 5 }),
      item('hipOff', '髋偏移', 'Hip offset', off(hip), '%H', { warn: Math.abs(off(hip)) > 5 }),
      item('knOff', '膝偏移', 'Knee offset', off(kn), '%H', { warn: Math.abs(off(kn)) > 4 }),
    ];
    hint = `观测侧 ${s.side}｜偏移以外踝铅垂线为基准，正值=前方 (+ anterior)，%H=占耳-踝高度百分比；颅椎角以肩峰近似 C7。`;
    L({ x: an.x, y: 0 }, an, C.ref, { dash: true });
    L(ear, sh, C.main); L(sh, hip, C.main); L(hip, kn, C.main); L(kn, an, C.main);
    for (const q of [ear, sh, hip, kn]) L(q, { x: an.x, y: q.y }, C.ref, { w: 1.5 });
    L(sh, { x: sh.x, y: ear.y - (sh.y - ear.y) * 0.3 }, C.ok, { dash: true, w: 2 });
    T(ear, `头前引 Head ${hf.toFixed(1)}°`, hf > 15 ? C.warn : C.main);
    T(sh, `肩 Sh ${off(sh).toFixed(1)}%`, C.ref);
    T(hip, `髋 Hip ${off(hip).toFixed(1)}%`, C.ref);
    T(kn, `膝 Knee ${off(kn).toFixed(1)}%`, C.ref);
  }

  else if (mode === 'frontStatic') {
    const ls = p[11], rs = p[12], lh = p[23], rh = p[24], le = p[7], re = p[8];
    const st = tilt(ls, rs), ht = tilt(lh, rh), et = tilt(le, re);
    const sg = Math.sign(lh.x - rh.x) || 1, hipW = Math.abs(lh.x - rh.x) || 1;
    const ms = mid(ls, rs), mh = mid(lh, rh);
    const shift = ((ms.x - mh.x) * sg / hipW) * 100;
    items = [
      item('shTilt', '双肩倾角', 'Shoulder tilt', st, '°', { note: higher(ls, rs), warn: st > 3 }),
      item('hipTilt', '骨盆倾角', 'Pelvic tilt', ht, '°', { note: higher(lh, rh), warn: ht > 3 }),
      item('headTilt', '头侧倾', 'Head tilt', et, '°', { note: higher(le, re), warn: et > 4 }),
      item('trunkShift', '躯干侧移', 'Trunk shift', shift, '%', { note: shift > 0 ? '偏左 L' : '偏右 R', warn: Math.abs(shift) > 10 }),
    ];
    hint = '倾角为连线与水平线夹角；躯干侧移=肩中点相对髋中点的水平偏移（占髋宽%）。拍摄需正对机位、相机水平。';
    const ext = Math.abs(ls.x - rs.x) * 0.35;
    for (const [a, b, m] of [[ls, rs, ms], [lh, rh, mh]]) {
      L(a, b, C.main, { w: 4 });
      L({ x: Math.min(a.x, b.x) - ext, y: m.y }, { x: Math.max(a.x, b.x) + ext, y: m.y }, C.ref, { dash: true, w: 2 });
    }
    L({ x: mh.x, y: 0 }, { x: mh.x, y: h }, C.ok, { dash: true, w: 2 });
    T(ms, `肩 Sh ${st.toFixed(1)}° ${higher(ls, rs)}`, st > 3 ? C.warn : C.main);
    T(mh, `髋 Hip ${ht.toFixed(1)}° ${higher(lh, rh)}`, ht > 3 ? C.warn : C.main);
  }

  else if (mode === 'frontSquat') {
    const sg = Math.sign(p[23].x - p[24].x) || 1; // +x 指向受试者左侧
    const hc = mid(p[23], p[24]), ac = mid(p[27], p[28]);
    const res = {};
    for (const [sd, hi, ki, ai] of [['L', 23, 25, 27], ['R', 24, 26, 28]]) {
      const H = p[hi], K = p[ki], A = p[ai];
      const ang = angle3(H, K, A);
      const medial = sd === 'L' ? -sg : sg;
      const dx = A.x - H.x, dy = A.y - H.y, len = Math.hypot(dx, dy) || 1;
      const t = ((K.x - H.x) * dx + (K.y - H.y) * dy) / (len * len);
      const devPx = (K.x - (H.x + t * dx)) * medial;
      const dev = (devPx / len) * 100;
      const fppa = (180 - ang) * (devPx >= 0 ? 1 : -1); // + = 内扣 valgus
      res[sd] = { ang, fppa, dev };
      const col = sd === 'L' ? C.L : C.R;
      L(H, A, C.ref, { dash: true, w: 2 });
      L(H, K, fppa > 10 ? C.warn : col, { w: 4 }); L(K, A, fppa > 10 ? C.warn : col, { w: 4 });
      T(K, `${sd} ${ang.toFixed(0)}° 内扣 ${fppa.toFixed(0)}°`, fppa > 10 ? C.warn : col);
    }
    const shift = ((hc.x - ac.x) * sg / (Math.abs(p[23].x - p[24].x) || 1)) * 100;
    const ht = tilt(p[23], p[24]);
    items = [
      item('kneeL', '左膝角', 'L knee', res.L.ang),
      item('kneeR', '右膝角', 'R knee', res.R.ang),
      item('fppaL', '左膝内扣', 'L valgus FPPA', res.L.fppa, '°', { warn: res.L.fppa > 10 }),
      item('fppaR', '右膝内扣', 'R valgus FPPA', res.R.fppa, '°', { warn: res.R.fppa > 10 }),
      item('devL', '左膝内移', 'L knee medial', res.L.dev, '%', { warn: res.L.dev > 8 }),
      item('devR', '右膝内移', 'R knee medial', res.R.dev, '%', { warn: res.R.dev > 8 }),
      item('shift', '重心侧移', 'Lateral shift', shift, '%', { note: shift > 0 ? '偏左 L' : '偏右 R', warn: Math.abs(shift) > 15 }),
      item('hipTilt', '骨盆倾角', 'Pelvic tilt', ht, '°', { note: higher(p[23], p[24]), warn: ht > 4 }),
    ];
    hint = '膝角=髋-膝-踝夹角(180°=伸直)；内扣FPPA 正值=膝内扣/负值=外翻；内移=膝偏离髋-踝连线占腿长%；侧移=髋中点相对双踝中点（占髋宽%）。看 min/max 追踪最深蹲位。';
    L({ x: ac.x, y: hc.y - Math.abs(ac.y - hc.y) * 0.2 }, { x: ac.x, y: ac.y }, C.ok, { dash: true, w: 2 });
    L(hc, { x: ac.x, y: hc.y }, Math.abs(shift) > 15 ? C.warn : C.ok, { w: 3 });
  }

  else if (mode === 'sideSquat') {
    const s = pickSide(p); side = s.side;
    const sh = p[s.sh], hip = p[s.hip], kn = p[s.kn], an = p[s.an];
    const trunk = fromVertical(sh, hip), tibia = fromVertical(kn, an), diff = trunk - tibia;
    const kneeFlex = 180 - angle3(hip, kn, an), hipAng = angle3(sh, hip, kn);
    const shAng = (hi, si, ei) => (p[si].v > 0.3 && p[ei].v > 0.3 ? angle3(p[hi], p[si], p[ei]) : NaN);
    const shL = shAng(23, 11, 13), shR = shAng(24, 12, 14);
    items = [
      item('trunk', '躯干前倾', 'Trunk lean', trunk),
      item('tibia', '胫骨前倾', 'Tibia angle', tibia),
      item('diff', '躯干-胫骨差', 'Trunk−Tibia', diff, '°', { note: diff > 0 ? '躯干更倾' : '胫骨更倾', warn: Math.abs(diff) > 15 }),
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
    T(hip, `躯干 Trunk ${trunk.toFixed(0)}°`, C.main);
    T(an, `胫骨 Tibia ${tibia.toFixed(0)}°`, C.ok);
    T(kn, `屈膝 ${kneeFlex.toFixed(0)}°`, C.ref);
    for (const [sd, si, ei, wi, v] of [['L', 11, 13, 15, shL], ['R', 12, 14, 16, shR]]) {
      if (!Number.isFinite(v)) continue;
      const col = sd === 'L' ? C.L : C.R;
      L(p[si], p[ei], col, { w: 4 }); L(p[ei], p[wi], col, { w: 3 });
      T(p[si], `${sd}肩 ${v.toFixed(0)}°`, col);
    }
  }
  return { mode, side, hint, items, lines, labels };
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
 * 绘制骨骼 + 模式参考线 + 角度标签。
 * @param rect 视频内容在画布中的矩形（已含 DPR）；s 线宽/字号缩放
 * @param summary 为 true 时左上角叠加完整指标面板（用于定格导出图）
 */
export function drawOverlay(ctx, res, lm, vw, vh, rect, s, summary = false, title = '') {
  const X = (x) => rect.x + (x * rect.w) / vw, Y = (y) => rect.y + (y * rect.h) / vh;
  const p = toPx(lm, vw, vh);
  ctx.save();
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.strokeStyle = C.bone; ctx.lineWidth = 2 * s; ctx.beginPath();
  for (const [i, j] of CONN) if (p[i].v > VIS && p[j].v > VIS) { ctx.moveTo(X(p[i].x), Y(p[i].y)); ctx.lineTo(X(p[j].x), Y(p[j].y)); }
  ctx.stroke();
  for (const l of res.lines) {
    ctx.setLineDash(l.dash ? [7 * s, 6 * s] : []);
    ctx.strokeStyle = l.color; ctx.lineWidth = (l.w ?? 3) * s;
    ctx.beginPath(); ctx.moveTo(X(l.a.x), Y(l.a.y)); ctx.lineTo(X(l.b.x), Y(l.b.y)); ctx.stroke();
  }
  ctx.setLineDash([]);
  for (const i of JOINTS) {
    if (p[i].v <= VIS) continue;
    ctx.fillStyle = i === 0 ? '#fff' : i % 2 ? C.L : C.R;
    ctx.beginPath(); ctx.arc(X(p[i].x), Y(p[i].y), 4 * s, 0, Math.PI * 2); ctx.fill();
  }
  ctx.font = `600 ${13 * s}px system-ui,-apple-system,"PingFang SC",sans-serif`;
  ctx.textBaseline = 'middle';
  const maxX = rect.x + rect.w;
  for (const t of res.labels) pill(ctx, X(t.at.x) + 10 * s, Y(t.at.y) - 14 * s, t.text, t.color, s, maxX);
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
