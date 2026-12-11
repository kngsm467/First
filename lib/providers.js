// 세 AI 제공자(OpenAI · Anthropic · Google Gemini) API 어댑터
// 공통 입력: { system, messages: [{ role: 'user'|'assistant', content }] }

const TIMEOUT_MS = 5 * 60 * 1000;

const LABELS = { openai: 'GPT', anthropic: 'Claude', gemini: 'Gemini' };

const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });

// 일시적 오류(과부하·속도 제한)는 최대 2번 자동 재시도, 사용자가 중지하면 즉시 취소
async function request(url, { method = 'POST', headers = {}, body, signal } = {}) {
  for (let attempt = 0; ; attempt++) {
    const signals = [AbortSignal.timeout(TIMEOUT_MS), signal].filter(Boolean);
    const res = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any(signals),
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* JSON이 아닌 응답 */
    }
    if (res.ok) return data;
    if (RETRY_STATUS.has(res.status) && attempt < 2) {
      const after = Number(res.headers.get('retry-after'));
      await sleep(after > 0 && after <= 30 ? after * 1000 : 1500 * 2 ** attempt, signal);
      continue;
    }
    const msg = data?.error?.message || data?.message || text.slice(0, 400);
    throw new Error(`HTTP ${res.status}: ${msg}`);
  }
}

// 출력 한도에 걸려 답이 비었을 때 원인을 알려 주는 오류
function emptyError(reason, truncated) {
  return new Error(
    truncated
      ? `출력 한도에 걸려 답변이 비었습니다 (${reason}). 추론(생각) 토큰도 한도에 포함되므로 설정에서 "최대 출력 토큰"을 늘려 주세요.`
      : `빈 응답 (${reason || '알 수 없음'})`,
  );
}

// Anthropic/Gemini는 user/assistant가 번갈아 나와야 하므로 같은 역할이 연속되면 합친다.
function mergeRoles(messages) {
  const out = [];
  for (const m of messages) {
    if (!m.content) continue;
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content += `\n\n${m.content}`;
    else out.push({ role: m.role, content: m.content });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

const trimSlash = (u) => u.replace(/\/+$/, '');

const adapters = {
  openai: {
    async chat(cfg, { system, messages, maxTokens, signal }) {
      const data = await request(`${trimSlash(cfg.baseUrl)}/chat/completions`, {
        signal,
        headers: { authorization: `Bearer ${cfg.apiKey}` },
        body: {
          model: cfg.model,
          messages: [{ role: 'system', content: system }, ...mergeRoles(messages)],
          max_completion_tokens: maxTokens,
        },
      });
      const choice = data?.choices?.[0];
      const truncated = choice?.finish_reason === 'length';
      const text = choice?.message?.content;
      if (!text) throw emptyError(`finish_reason: ${choice?.finish_reason}`, truncated);
      return { text, truncated, usage: { input: data?.usage?.prompt_tokens, output: data?.usage?.completion_tokens } };
    },
    async models(cfg) {
      const data = await request(`${trimSlash(cfg.baseUrl)}/models`, {
        method: 'GET',
        headers: { authorization: `Bearer ${cfg.apiKey}` },
      });
      return (data?.data || [])
        .map((m) => m.id)
        .filter((m) => /^(gpt|o\d|chatgpt)/.test(m) && !/(image|audio|tts|transcribe|realtime|embedding|search)/.test(m))
        .sort()
        .reverse();
    },
  },

  anthropic: {
    async chat(cfg, { system, messages, maxTokens, signal }) {
      const data = await request(`${trimSlash(cfg.baseUrl)}/messages`, {
        signal,
        headers: { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' },
        body: { model: cfg.model, max_tokens: maxTokens, system, messages: mergeRoles(messages) },
      });
      const text = (data?.content || [])
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('');
      const truncated = data?.stop_reason === 'max_tokens';
      if (!text) throw emptyError(`stop_reason: ${data?.stop_reason}`, truncated);
      return { text, truncated, usage: { input: data?.usage?.input_tokens, output: data?.usage?.output_tokens } };
    },
    async models(cfg) {
      const data = await request(`${trimSlash(cfg.baseUrl)}/models?limit=1000`, {
        method: 'GET',
        headers: { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' },
      });
      return (data?.data || []).map((m) => m.id);
    },
  },

  gemini: {
    async chat(cfg, { system, messages, maxTokens, signal }) {
      const model = cfg.model.replace(/^models\//, '');
      const data = await request(`${trimSlash(cfg.baseUrl)}/models/${encodeURIComponent(model)}:generateContent`, {
        signal,
        headers: { 'x-goog-api-key': cfg.apiKey },
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents: mergeRoles(messages).map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          })),
          generationConfig: { maxOutputTokens: maxTokens },
          // Google 검색 연동(그라운딩): 최신 정보를 검색해 답하고 출처를 붙임
          ...(cfg.webSearch ? { tools: [{ google_search: {} }] } : {}),
        },
      });
      const cand = data?.candidates?.[0];
      const text = (cand?.content?.parts || [])
        .filter((p) => p.text && !p.thought)
        .map((p) => p.text)
        .join('');
      const truncated = cand?.finishReason === 'MAX_TOKENS';
      if (!text) throw emptyError(`finishReason: ${cand?.finishReason || data?.promptFeedback?.blockReason}`, truncated);
      const u = data?.usageMetadata || {};
      const seen = new Set();
      const sources = (cand?.groundingMetadata?.groundingChunks || [])
        .map((c) => c.web)
        .filter((w) => w?.uri && !seen.has(w.uri) && seen.add(w.uri));
      const cited = sources.length ? `${text}\n\n**Google 검색 출처**\n${sources.map((w, i) => `${i + 1}. [${(w.title || w.uri).replace(/[[\]]/g, '')}](${w.uri})`).join('\n')}` : text;
      return { text: cited, truncated, usage: { input: u.promptTokenCount, output: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) } };
    },
    async models(cfg) {
      const data = await request(`${trimSlash(cfg.baseUrl)}/models?pageSize=1000`, {
        method: 'GET',
        headers: { 'x-goog-api-key': cfg.apiKey },
      });
      return (data?.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => m.name.replace(/^models\//, ''))
        .filter((m) => /^gemini/.test(m))
        .sort()
        .reverse();
    },
  },
};

function getAdapter(provider) {
  const a = adapters[provider];
  if (!a) throw new Error(`알 수 없는 제공자: ${provider}`);
  return a;
}

module.exports = { LABELS, PROVIDERS: Object.keys(adapters), getAdapter, mergeRoles };
