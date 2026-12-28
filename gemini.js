// gemini.js — Gemini API 封装（API Key / 模型名 / 思考深度仅保存在本机 localStorage，不硬编码）
const KEY = 'pvl.gemini';
export const DEFAULT_MODEL = 'gemini-helium';
export const MODEL_PRESETS = ['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'];
export const THINKING_LEVELS = ['LOW', 'MEDIUM', 'HIGH'];
export const DEFAULT_THINKING_LEVEL = 'MEDIUM';

function normThinkingLevel(v) {
  const up = String(v || '').trim().toUpperCase();
  return THINKING_LEVELS.includes(up) ? up : DEFAULT_THINKING_LEVEL;
}

export function getGeminiConfig() {
  let c = {};
  try { c = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { /* ignore */ }
  return {
    apiKey: c.apiKey || '',
    model: c.model || DEFAULT_MODEL,
    thinkingLevel: normThinkingLevel(c.thinkingLevel),
  };
}
export function setGeminiConfig({ apiKey, model, thinkingLevel }) {
  const prev = getGeminiConfig();
  localStorage.setItem(KEY, JSON.stringify({
    apiKey: apiKey !== undefined ? (apiKey || '').trim() : prev.apiKey,
    model: model !== undefined ? ((model || '').trim() || DEFAULT_MODEL) : prev.model,
    thinkingLevel: thinkingLevel !== undefined ? normThinkingLevel(thinkingLevel) : prev.thinkingLevel,
  }));
}

const PROMPT = `你是一名资深运动康复治疗师/物理治疗师。
说明：本请求仅用于运动康复教学与体态评估演示。所附图像为中性人体体态或动作定格画面（已叠加 MediaPipe 骨骼关键点与角度标注）。请完全忽略受试者的外貌、体态评价与着装因素，仅基于解剖力线、关节相对位置以及下方传入的角度测量 JSON 数据进行客观、谨慎的生物力学分析。

数据说明：
- 单位为度（°）或百分比（% / %H / %髋宽）；左右均指受试者解剖学左右；
- stats 为视频播放期间各指标的 min / avg / max；若某指标为 null，表示该帧因遮挡或角度不佳未测得，请在 limitations 中说明而不要编造数值。

强制要求：
1) 除 tight_muscles / weak_muscles 的 name_en（英文解剖名）和 ipa_us（美式音标 IPA）外，其余所有 JSON 字段的值必须全部使用简体中文，严禁输出英文占位符、无意义短句或与体态分析无关的文案；
2) summary：2-4 句简体中文总体观察；
3) compensations：可能的代偿模式，每条必须引用 JSON 中的具体数值作为依据；
4) tight_muscles / weak_muscles：可能过紧/过度活跃与可能偏弱/抑制的肌群，每项必须给出：
   - muscle：简体中文肌群名（如“上斜方肌”）；
   - name_en：标准英文解剖学名（如“Upper Trapezius”）；
   - ipa_us：该英文解剖名的美式国际音标（如“/ˈʌp.ər trəˈpiː.zi.əs/”）；
   - reason：简体中文简要原因说明（注明仅作学习与康复参考，不构成医疗诊断）；
   - confidence：仅能填 "高"、"中" 或 "低"；
5) suggestions：3-5 条针对性的纠正训练或复测建议；
6) limitations：指出拍摄角度、遮挡、2D 投影误差或缺失指标导致的测量局限；
7) disclaimer：简体中文非医疗诊断免责声明（结论仅作运动康复教学与学习参考，不构成医疗诊断）。

测量数据如下：
`;

const str = (description) => ({ type: 'STRING', description });
const conf = () => ({ type: 'STRING', enum: ['高', '中', '低'], description: '置信度：高、中或低' });
const arrObj = (properties, required, description) => ({
  type: 'ARRAY',
  description,
  items: { type: 'OBJECT', properties, required },
});

const MUSCLE_PROPS = {
  muscle: str('肌群中文名称（简体中文，如“上斜方肌”）'),
  name_en: str('标准英文解剖学名称（如“Upper Trapezius”）'),
  ipa_us: str('英文解剖学名称的美式国际音标 IPA（如“/ˈʌp.ər trəˈpiː.zi.əs/”）'),
  reason: str('简体中文简要原因说明，注明仅作学习参考、非医疗诊断'),
  confidence: conf(),
};
const MUSCLE_REQ = ['muscle', 'name_en', 'ipa_us', 'reason', 'confidence'];

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    summary: str('总体体态/动作评估摘要（简体中文，2-4句）'),
    compensations: arrObj(
      {
        pattern: str('代偿模式名称（简体中文）'),
        evidence: str('判断依据，需引用具体角度或百分比数值（简体中文）'),
      },
      ['pattern', 'evidence'],
      '可能的代偿模式列表',
    ),
    tight_muscles: arrObj(MUSCLE_PROPS, MUSCLE_REQ, '可能过紧/过度活跃的肌群（含英文解剖名与美式音标）'),
    weak_muscles: arrObj(MUSCLE_PROPS, MUSCLE_REQ, '可能偏弱/抑制的肌群（含英文解剖名与美式音标）'),
    suggestions: { type: 'ARRAY', description: '3-5条针对性纠正训练或复测建议（简体中文）', items: str('单条建议（简体中文）') },
    limitations: { type: 'ARRAY', description: '拍摄角度、遮挡或2D投影误差等测量局限（简体中文）', items: str('单条测量局限（简体中文）') },
    disclaimer: str('非医疗诊断免责声明（简体中文）'),
  },
  required: ['summary', 'compensations', 'tight_muscles', 'weak_muscles', 'suggestions', 'limitations', 'disclaimer'],
};

const MAX_TOKENS_BY_LEVEL = { LOW: 4096, MEDIUM: 6144, HIGH: 8192 };
const FALLBACK_THINKING_BUDGET = 1024;
const CJK_RE = /[\u4e00-\u9fff]/;
const LATIN_WORD_RE = /[A-Za-z]{2,}/;
const PLACEHOLDER_RE = /shouldn['’]t be here|placeholder|lorem ipsum/i;

function isAbnormalEnglishText(val) {
  if (typeof val !== 'string') return false;
  const s = val.trim();
  if (!s) return false;
  if (PLACEHOLDER_RE.test(s)) return true;
  // 纯英文（不含任何中文汉字）且含英文单词，极可能是异常占位或英文拒答
  return !CJK_RE.test(s) && LATIN_WORD_RE.test(s);
}

/** 检查结构化结果中是否出现异常短英文、占位文案或关键字段缺失 */
export function detectAbnormalFields(json) {
  const issues = [];
  if (!json || typeof json !== 'object' || Array.isArray(json)) return issues;

  const checkZh = (path, val) => {
    if (isAbnormalEnglishText(val)) {
      const sample = String(val).trim().slice(0, 120);
      issues.push(`字段 ${path} 出现异常英文/占位文本：“${sample}”`);
    }
  };
  const checkPlaceholderOnly = (path, val) => {
    if (typeof val === 'string' && PLACEHOLDER_RE.test(val.trim())) {
      issues.push(`字段 ${path} 出现异常占位文本：“${val.trim().slice(0, 120)}”`);
    }
  };

  if (typeof json.summary !== 'string' || !json.summary.trim()) {
    issues.push('字段 summary 为空');
  } else {
    checkZh('summary', json.summary);
  }
  checkZh('disclaimer', json.disclaimer);

  if (Array.isArray(json.compensations)) {
    json.compensations.forEach((r, i) => {
      checkZh(`compensations[${i}].pattern`, r?.pattern);
      checkZh(`compensations[${i}].evidence`, r?.evidence);
    });
  }
  for (const k of ['tight_muscles', 'weak_muscles']) {
    if (Array.isArray(json[k])) {
      json[k].forEach((r, i) => {
        checkZh(`${k}[${i}].muscle`, r?.muscle);
        checkPlaceholderOnly(`${k}[${i}].name_en`, r?.name_en);
        checkPlaceholderOnly(`${k}[${i}].ipa_us`, r?.ipa_us);
        checkZh(`${k}[${i}].reason`, r?.reason);
        checkZh(`${k}[${i}].confidence`, r?.confidence);
      });
    }
  }
  for (const k of ['suggestions', 'limitations']) {
    if (Array.isArray(json[k])) {
      json[k].forEach((s, i) => checkZh(`${k}[${i}]`, s));
    }
  }
  return issues;
}

function tryParseJSON(raw) {
  if (!raw) return { json: null, parseError: null };
  try {
    return { json: JSON.parse(raw), parseError: null };
  } catch (err) {
    const fenced = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fenced) {
      try {
        return { json: JSON.parse(fenced[1]), parseError: null };
      } catch (err2) {
        return { json: null, parseError: err2.message || String(err2) };
      }
    }
    return { json: null, parseError: err.message || String(err) };
  }
}

/**
 * 解析 Gemini generateContent 响应：
 * - 跳过 part.thought === true 的思考片段
 * - 合并全部非思考 text 片段后解析 JSON
 * - 收集 finishReason / promptFeedback / safetyRatings 与异常告警
 */
export function parseGeminiResponse(data, { model = '', thinkingMode = '' } = {}) {
  const candidate = data?.candidates?.[0] || null;
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const thoughtPartsCount = parts.filter((p) => p && p.thought === true).length;
  const raw = parts
    .filter((p) => p && p.thought !== true && typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim();

  const finishReason = candidate?.finishReason || null;
  const finishMessage = candidate?.finishMessage || null;
  const promptFeedback = data?.promptFeedback || null;
  const safetyRatings = candidate?.safetyRatings || promptFeedback?.safetyRatings || [];
  const usageMetadata = data?.usageMetadata || null;

  const { json, parseError } = tryParseJSON(raw);
  const warnings = [];

  if (promptFeedback?.blockReason) {
    warnings.push(`请求被策略拦截（blockReason: ${promptFeedback.blockReason}${promptFeedback.blockReasonMessage ? `，${promptFeedback.blockReasonMessage}` : ''}）`);
  }
  if (!candidate) {
    warnings.push('响应中未包含有效候选结果（candidates 为空）');
  } else if (finishReason && finishReason !== 'STOP') {
    warnings.push(`生成未正常完成（finishReason: ${finishReason}${finishMessage ? `，${finishMessage}` : ''}）`);
  } else if (!finishReason) {
    warnings.push('响应缺少 finishReason 字段');
  }

  if (!raw) {
    warnings.push(`未返回非思考正文内容（已跳过 ${thoughtPartsCount} 个 thought 片段）`);
  } else if (parseError) {
    warnings.push(`JSON 解析失败：${parseError}`);
  } else if (!json || typeof json !== 'object' || Array.isArray(json)) {
    warnings.push('返回的 JSON 结构异常（根元素不是对象）');
  } else {
    warnings.push(...detectAbnormalFields(json));
  }

  const rawSummary = raw
    ? (raw.length > 1500 ? `${raw.slice(0, 1500)}\n…（已截断，总长 ${raw.length} 字符）` : raw)
    : JSON.stringify({
        promptFeedback,
        candidate: candidate
          ? { finishReason, finishMessage, safetyRatings, partsCount: parts.length, thoughtPartsCount }
          : null,
      }, null, 2);

  return {
    json: json && typeof json === 'object' && !Array.isArray(json) ? json : null,
    raw,
    warnings,
    meta: {
      model,
      thinkingMode,
      finishReason,
      finishMessage,
      promptFeedback,
      safetyRatings,
      usageMetadata,
      thoughtPartsCount,
      rawSummary,
    },
  };
}

async function postGenerateContent({ url, apiKey, contents, generationConfig, signal }) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({ contents, generationConfig }),
    signal,
  });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

function isThinkingConfigError(res, data) {
  if (res.status !== 400) return false;
  const msg = String(data?.error?.message || '');
  return /thinking/i.test(msg);
}

/**
 * 发送定格合成图（JPEG dataURL）与角度 JSON 至 Gemini。
 * @returns {Promise<{json: object|null, raw: string, warnings: string[], meta: object}>}
 */
export async function analyzeWithGemini({ imageDataUrl, payload, signal }) {
  const { apiKey, model, thinkingLevel } = getGeminiConfig();
  if (!apiKey) throw new Error('请先在 ⚙ 设置中填写 Gemini API Key。');
  const name = model.replace(/^models\//, '');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(name)}:generateContent`;
  const contents = [{
    role: 'user',
    parts: [
      { text: PROMPT + JSON.stringify(payload, null, 1) },
      { inlineData: { mimeType: 'image/jpeg', data: imageDataUrl.split(',')[1] } },
    ],
  }];
  const level = normThinkingLevel(thinkingLevel);
  const baseGenConfig = {
    temperature: 0.3,
    maxOutputTokens: MAX_TOKENS_BY_LEVEL[level] || 6144,
    responseMimeType: 'application/json',
    responseSchema: SCHEMA,
  };

  let thinkingMode = `thinkingLevel:${level}`;
  let { res, data } = await postGenerateContent({
    url,
    apiKey,
    contents,
    generationConfig: { ...baseGenConfig, thinkingConfig: { thinkingLevel: level } },
    signal,
  });

  // 兼容不支持 thinkingLevel 或不支持 thinkingConfig 的旧模型，逐级回退
  if (!res.ok && isThinkingConfigError(res, data)) {
    const errMsg = String(data?.error?.message || '');
    const levelRejected = /thinking_?level/i.test(errMsg) && !/not supported|does not support thinking/i.test(errMsg);
    if (levelRejected) {
      thinkingMode = `thinkingBudget:${FALLBACK_THINKING_BUDGET} (fallback)`;
      ({ res, data } = await postGenerateContent({
        url,
        apiKey,
        contents,
        generationConfig: { ...baseGenConfig, thinkingConfig: { thinkingBudget: FALLBACK_THINKING_BUDGET } },
        signal,
      }));
    }
    if (!res.ok && isThinkingConfigError(res, data)) {
      thinkingMode = 'omitted (fallback)';
      ({ res, data } = await postGenerateContent({
        url,
        apiKey,
        contents,
        generationConfig: baseGenConfig,
        signal,
      }));
    }
  }

  if (!res.ok) {
    throw new Error(`Gemini 请求失败（${res.status}）：${data.error?.message || res.statusText}`);
  }
  return parseGeminiResponse(data, { model: name, thinkingMode });
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtSafetyRatings(ratings) {
  if (!Array.isArray(ratings) || !ratings.length) return '无';
  return ratings.map((r) => {
    const cat = String(r.category || 'UNKNOWN').replace(/^HARM_CATEGORY_/, '');
    const prob = r.probability || 'UNKNOWN';
    return `${cat}: ${prob}${r.blocked ? ' [BLOCKED]' : ''}`;
  }).join('；');
}

function fmtUsage(u) {
  if (!u || typeof u !== 'object') return '';
  const parts = [];
  if (Number.isFinite(u.promptTokenCount)) parts.push(`输入 ${u.promptTokenCount}`);
  if (Number.isFinite(u.candidatesTokenCount)) parts.push(`正文 ${u.candidatesTokenCount}`);
  if (Number.isFinite(u.thoughtsTokenCount)) parts.push(`思考 ${u.thoughtsTokenCount}`);
  if (Number.isFinite(u.totalTokenCount)) parts.push(`总计 ${u.totalTokenCount}`);
  return parts.join(' / ');
}

function renderDiagnosticsHTML({ meta = {}, warnings = [], raw = '' }) {
  const usage = fmtUsage(meta.usageMetadata);
  const blockInfo = meta.promptFeedback?.blockReason
    ? `${meta.promptFeedback.blockReason}${meta.promptFeedback.blockReasonMessage ? ` (${meta.promptFeedback.blockReasonMessage})` : ''}`
    : '无';
  const rows = [
    `<li><b>模型：</b>${esc(meta.model || '未知')}${meta.thinkingMode ? `（${esc(meta.thinkingMode)}）` : ''}</li>`,
    `<li><b>finishReason：</b>${esc(meta.finishReason || '无')}${meta.finishMessage ? `（${esc(meta.finishMessage)}）` : ''}</li>`,
    `<li><b>promptFeedback：</b>${esc(blockInfo)}</li>`,
    `<li><b>safetyRatings：</b>${esc(fmtSafetyRatings(meta.safetyRatings))}</li>`,
    usage ? `<li><b>Token 用量：</b>${esc(usage)}</li>` : '',
  ].filter(Boolean).join('');

  return `<div class="ai-diag">
    <p class="err"><b>⚠ 返回异常提示（排查信息）</b></p>
    ${warnings.length ? `<ul>${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
    <details open>
      <summary>原始返回摘要与状态元数据</summary>
      <ul>${rows}</ul>
      <pre>${esc(meta.rawSummary || raw || '（空）')}</pre>
    </details>
  </div>`;
}

function fmtMuscleHTML(r) {
  const en = r?.name_en ? ` <span class="mus-en">${esc(r.name_en)}</span>` : '';
  const ipa = r?.ipa_us ? ` <code class="mus-ipa">${esc(r.ipa_us)}</code>` : '';
  const cf = r?.confidence ? `<span class="mus-conf">（${esc(r.confidence)}）</span>` : '';
  return `<b>${esc(r?.muscle)}</b>${en}${ipa}${cf}：${esc(r?.reason)}`;
}

function fmtMuscleLine(r) {
  const cols = [r?.muscle || ''];
  if (r?.name_en) cols.push(r.name_en);
  if (r?.ipa_us) cols.push(r.ipa_us);
  const head = cols.filter(Boolean).join(' | ');
  const cf = r?.confidence ? `（置信度：${r.confidence}）` : '';
  return `- ${head}${cf}${r?.reason ? ` — ${r.reason}` : ''}`;
}

export function renderGeminiHTML(res) {
  const { json, raw = '', meta = {}, warnings = [] } = res || {};
  const diag = (!json || warnings.length > 0) ? renderDiagnosticsHTML({ meta, warnings, raw }) : '';
  if (!json) return diag || `<pre>${esc(raw)}</pre>`;
  const list = (title, rows, fn) => (Array.isArray(rows) && rows.length ? `<h3>${title}</h3><ul>${rows.map((r) => `<li>${fn(r)}</li>`).join('')}</ul>` : '');
  return diag
    + `<h3>总结 Summary</h3><p>${esc(json.summary)}</p>`
    + list('代偿模式 Compensations', json.compensations, (r) => `<b>${esc(r?.pattern)}</b>：${esc(r?.evidence)}`)
    + list('可能过紧 / 过度活跃 Tight', json.tight_muscles, fmtMuscleHTML)
    + list('可能偏弱 / 抑制 Weak', json.weak_muscles, fmtMuscleHTML)
    + list('训练与复测建议 Suggestions', json.suggestions, esc)
    + list('测量局限 Limitations', json.limitations, esc)
    + `<p class="muted small">${esc(json.disclaimer)}</p>`;
}

export function geminiMusclesToText(res) {
  const json = res?.json;
  if (!json) return '';
  const tight = Array.isArray(json.tight_muscles) ? json.tight_muscles : [];
  const weak = Array.isArray(json.weak_muscles) ? json.weak_muscles : [];
  if (!tight.length && !weak.length) return '';
  const lines = [];
  if (tight.length) {
    lines.push('【可能过紧 / 过度活跃 Tight】', ...tight.map(fmtMuscleLine), '');
  }
  if (weak.length) {
    lines.push('【可能偏弱 / 抑制 Weak】', ...weak.map(fmtMuscleLine), '');
  }
  lines.push('注：以上肌群与解剖名称/音标仅作运动康复学习与训练参考，不构成医疗诊断。');
  return lines.join('\n').trim();
}

export function geminiToText(res) {
  const { json, raw = '', meta = {}, warnings = [] } = res || {};
  const lines = [];
  if (json) {
    lines.push(
      '## 总结', json.summary || '',
      '## 代偿模式', ...(Array.isArray(json.compensations) ? json.compensations : []).map((r) => `- ${r?.pattern || ''}：${r?.evidence || ''}`),
      '## 可能过紧 / 过度活跃', ...(Array.isArray(json.tight_muscles) ? json.tight_muscles : []).map(fmtMuscleLine),
      '## 可能偏弱 / 抑制', ...(Array.isArray(json.weak_muscles) ? json.weak_muscles : []).map(fmtMuscleLine),
      '## 建议', ...(Array.isArray(json.suggestions) ? json.suggestions : []).map((s) => `- ${s}`),
      '## 局限', ...(Array.isArray(json.limitations) ? json.limitations : []).map((s) => `- ${s}`),
      json.disclaimer || '',
    );
  }
  if (!json || warnings.length > 0) {
    lines.push(
      '',
      '## 诊断信息',
      ...warnings.map((w) => `- ${w}`),
      `- model: ${meta.model || '未知'} (${meta.thinkingMode || '-'})`,
      `- finishReason: ${meta.finishReason || '无'}`,
      `- promptFeedback: ${meta.promptFeedback?.blockReason || '无'}`,
      `- safetyRatings: ${fmtSafetyRatings(meta.safetyRatings)}`,
      '### 原始返回摘要',
      meta.rawSummary || raw || '（空）',
    );
  }
  return lines.join('\n').trim();
}
