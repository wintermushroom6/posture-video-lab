// compare.js — 定格记录双图对比视图与纯文本对比报告（无外部依赖）
import { fmtItem } from './angles.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtTime(t) {
  t = Math.max(0, t || 0);
  const m = Math.floor(t / 60);
  return `${m}:${(t - m * 60).toFixed(2).padStart(5, '0')}`;
}

/**
 * 对两条定格记录按指标 key 对齐并计算差值（Δ = B - A）。
 */
export function computeComparison(recA, recB) {
  const mapA = new Map((recA?.items || []).map((it) => [it.key, it]));
  const mapB = new Map((recB?.items || []).map((it) => [it.key, it]));
  const keys = [...new Set([...mapA.keys(), ...mapB.keys()])];

  const rows = keys.map((key) => {
    const a = mapA.get(key) || null;
    const b = mapB.get(key) || null;
    const ref = b || a;
    const va = a && Number.isFinite(a.value) ? a.value : NaN;
    const vb = b && Number.isFinite(b.value) ? b.value : NaN;
    const digits = ref?.digits ?? 1;
    const unit = ref?.unit || '';
    const hasBoth = Number.isFinite(va) && Number.isFinite(vb);
    const delta = hasBoth ? vb - va : NaN;
    const eps = 0.5 * 10 ** -digits;
    let arrow = '—';
    let dir = 'flat';
    let deltaText = '—';
    if (hasBoth) {
      if (Math.abs(delta) < eps) {
        arrow = '→';
        dir = 'flat';
        deltaText = `0.${'0'.repeat(digits)}${unit}`;
      } else if (delta > 0) {
        arrow = '↑';
        dir = 'up';
        deltaText = `+${delta.toFixed(digits)}${unit}`;
      } else {
        arrow = '↓';
        dir = 'down';
        deltaText = `${delta.toFixed(digits)}${unit}`;
      }
    }
    return {
      key,
      zh: ref?.zh || key,
      en: ref?.en || '',
      unit,
      aText: a ? fmtItem({ ...a, value: a.value ?? NaN }) : '—',
      bText: b ? fmtItem({ ...b, value: b.value ?? NaN }) : '—',
      delta,
      arrow,
      dir,
      deltaText,
    };
  });

  return {
    sameMode: recA?.mode === recB?.mode,
    rows,
  };
}

export function renderCompareHTML(recA, recB) {
  const cmp = computeComparison(recA, recB);
  const card = (tag, rec) => `
    <div class="cmp-card">
      <div class="cmp-head"><span class="cmp-badge">${tag}</span><b>${esc(rec.modeName || rec.mode)}</b></div>
      <img src="${rec.img}" alt="记录 ${tag} 定格图">
      <div class="cmp-meta">${esc(new Date(rec.createdAt).toLocaleString())} · 视频 ${fmtTime(rec.videoTime)}${rec.side ? ` · ${esc(rec.side)}侧` : ''}</div>
    </div>`;

  const modeWarn = cmp.sameMode
    ? ''
    : '<p class="muted small">⚠ 两条记录属于不同评估模式，仅对共有指标计算 Δ 差值（B − A）。</p>';

  const body = cmp.rows.length
    ? cmp.rows.map((r) => `
      <tr>
        <td><b>${esc(r.zh)}</b><small>${esc(r.en)}</small></td>
        <td>${esc(r.aText)}</td>
        <td>${esc(r.bText)}</td>
        <td class="delta ${r.dir}">${esc(r.arrow)} ${esc(r.deltaText)}</td>
      </tr>`).join('')
    : '<tr><td colspan="4" class="muted">无可对比的角度指标</td></tr>';

  return `
    <div class="cmp-grid">${card('A（前）', recA)}${card('B（后）', recB)}</div>
    ${modeWarn}
    <div class="cmp-table-wrap">
      <table class="cmp-table">
        <thead><tr><th>指标 Metric</th><th>记录 A</th><th>记录 B</th><th>差值 Δ (B−A)</th></tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>`;
}

export function compareToText(recA, recB) {
  const cmp = computeComparison(recA, recB);
  const lines = [
    '体态定格双图对比报告 Posture Comparison',
    `记录 A：${recA.modeName || recA.mode} | ${new Date(recA.createdAt).toLocaleString()} | ${recA.fileName || '-'} @ ${fmtTime(recA.videoTime)}`,
    `记录 B：${recB.modeName || recB.mode} | ${new Date(recB.createdAt).toLocaleString()} | ${recB.fileName || '-'} @ ${fmtTime(recB.videoTime)}`,
    '',
  ];
  if (!cmp.sameMode) lines.push('提示：两条记录评估模式不同，仅对共有指标计算差值 Δ (B - A)。', '');
  for (const r of cmp.rows) {
    lines.push(`- ${r.zh} ${r.en}：A ${r.aText} → B ${r.bText}（Δ ${r.arrow} ${r.deltaText}）`);
  }
  lines.push('', '注：仅供体态观察与训练参考，不构成医疗诊断。');
  return lines.join('\n');
}
