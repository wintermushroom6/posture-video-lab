// gemini.js — Gemini API 封装（API Key / 模型名仅保存在本机 localStorage，不硬编码）
const KEY = 'pvl.gemini';
export const DEFAULT_MODEL = 'gemini-flash-latest';

export function getGeminiConfig() {
  let c = {};
  try { c = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { /* ignore */ }
  return { apiKey: c.apiKey || '', model: c.model || DEFAULT_MODEL };
}
export function setGeminiConfig({ apiKey, model }) {
  localStorage.setItem(KEY, JSON.stringify({ apiKey: (apiKey || '').trim(), model: (model || '').trim() || DEFAULT_MODEL }));
}

const PROMPT = `你是一名资深运动康复治疗师/物理治疗师。下面提供一张带 MediaPipe 骨骼与角度标注的体态/动作定格图，以及对应的角度测量 JSON（单位：度或百分比；左右指受试者解剖学左右；stats 为视频播放期间的 min/avg/max）。
请基于图像与数据，给出客观、谨慎的中文分析：
1) 可能的代偿模式（每条给出依据：引用具体角度数值）；
2) 可能过紧/过度活跃的肌群，与可能偏弱/抑制的肌群（标注置信度 高/中/低）；
3) 3-5 条针对性的纠正训练或复测建议；
4) 指出拍摄角度、遮挡或 2D 投影误差可能导致的测量局限。
不要做医学诊断，结论仅作康复训练参考。测量数据如下：
`;

const arr = (props) => ({ type: 'ARRAY', items: { type: 'OBJECT', properties: props } });
const SCHEMA = {
  type: 'OBJECT',
  properties: {
    summary: { type: 'STRING' },
    compensations: arr({ pattern: { type: 'STRING' }, evidence: { type: 'STRING' } }),
    tight_muscles: arr({ muscle: { type: 'STRING' }, reason: { type: 'STRING' }, confidence: { type: 'STRING' } }),
    weak_muscles: arr({ muscle: { type: 'STRING' }, reason: { type: 'STRING' }, confidence: { type: 'STRING' } }),
    suggestions: { type: 'ARRAY', items: { type: 'STRING' } },
    limitations: { type: 'ARRAY', items: { type: 'STRING' } },
    disclaimer: { type: 'STRING' },
  },
  required: ['summary', 'compensations', 'tight_muscles', 'weak_muscles', 'suggestions', 'disclaimer'],
};

/**
 * 发送定格合成图（JPEG dataURL）与角度 JSON 至 Gemini。
 * @returns {Promise<{json: object|null, raw: string}>}
 */
export async function analyzeWithGemini({ imageDataUrl, payload, signal }) {
  const { apiKey, model } = getGeminiConfig();
  if (!apiKey) throw new Error('请先在 ⚙ 设置中填写 Gemini API Key。');
  const name = model.replace(/^models\//, '');
  const body = {
    contents: [{
      role: 'user',
      parts: [
        { text: PROMPT + JSON.stringify(payload, null, 1) },
        { inlineData: { mimeType: 'image/jpeg', data: imageDataUrl.split(',')[1] } },
      ],
    }],
    generationConfig: { temperature: 0.4, responseMimeType: 'application/json', responseSchema: SCHEMA },
  };
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(name)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Gemini 请求失败（${res.status}）：${data.error?.message || res.statusText}`);
  const raw = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  if (!raw) throw new Error('Gemini 未返回内容（可能被安全策略拦截）：' + (data.promptFeedback?.blockReason || data.candidates?.[0]?.finishReason || '未知'));
  try { return { json: JSON.parse(raw), raw }; } catch { return { json: null, raw }; }
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderGeminiHTML({ json, raw }) {
  if (!json) return `<pre>${esc(raw)}</pre>`;
  const list = (title, rows, fn) => (rows?.length ? `<h3>${title}</h3><ul>${rows.map((r) => `<li>${fn(r)}</li>`).join('')}</ul>` : '');
  const mus = (r) => `<b>${esc(r.muscle)}</b>${r.confidence ? `（${esc(r.confidence)}）` : ''}：${esc(r.reason)}`;
  return `<h3>总结 Summary</h3><p>${esc(json.summary)}</p>`
    + list('代偿模式 Compensations', json.compensations, (r) => `<b>${esc(r.pattern)}</b>：${esc(r.evidence)}`)
    + list('可能过紧 / 过度活跃 Tight', json.tight_muscles, mus)
    + list('可能偏弱 / 抑制 Weak', json.weak_muscles, mus)
    + list('训练与复测建议 Suggestions', json.suggestions, esc)
    + list('测量局限 Limitations', json.limitations, esc)
    + `<p class="muted small">${esc(json.disclaimer)}</p>`;
}

export function geminiToText({ json, raw }) {
  if (!json) return raw;
  const m = (r) => `- ${r.muscle}${r.confidence ? `（${r.confidence}）` : ''}：${r.reason}`;
  return [
    '## 总结', json.summary,
    '## 代偿模式', ...(json.compensations || []).map((r) => `- ${r.pattern}：${r.evidence}`),
    '## 可能过紧', ...(json.tight_muscles || []).map(m),
    '## 可能偏弱', ...(json.weak_muscles || []).map(m),
    '## 建议', ...(json.suggestions || []).map((s) => `- ${s}`),
    '## 局限', ...(json.limitations || []).map((s) => `- ${s}`),
    json.disclaimer || '',
  ].join('\n');
}
