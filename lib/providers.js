// 세 AI 제공자(OpenAI · Anthropic · Google Gemini) API 어댑터
// 공통 입력: { system, messages: [{ role: 'user'|'assistant', content }] }

const TIMEOUT_MS = 5 * 60 * 1000;

const LABELS = { openai: 'GPT', anthropic: 'Claude', gemini: 'Gemini' };

async function request(url, { method = 'POST', headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* JSON이 아닌 응답 */
  }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || text.slice(0, 400);
    throw new Error(`HTTP ${res.status}: ${msg}`);
  }
  return data;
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
    async chat(cfg, { system, messages, maxTokens }) {
      const data = await request(`${trimSlash(cfg.baseUrl)}/chat/completions`, {
        headers: { authorization: `Bearer ${cfg.apiKey}` },
        body: {
          model: cfg.model,
          messages: [{ role: 'system', content: system }, ...mergeRoles(messages)],
          max_completion_tokens: maxTokens,
        },
      });
      const text = data?.choices?.[0]?.message?.content;
      if (!text) throw new Error(`빈 응답 (finish_reason: ${data?.choices?.[0]?.finish_reason || '알 수 없음'})`);
      return text;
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
    async chat(cfg, { system, messages, maxTokens }) {
      const data = await request(`${trimSlash(cfg.baseUrl)}/messages`, {
        headers: { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' },
        body: { model: cfg.model, max_tokens: maxTokens, system, messages: mergeRoles(messages) },
      });
      const text = (data?.content || [])
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('');
      if (!text) throw new Error(`빈 응답 (stop_reason: ${data?.stop_reason || '알 수 없음'})`);
      return text;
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
    async chat(cfg, { system, messages, maxTokens }) {
      const model = cfg.model.replace(/^models\//, '');
      const data = await request(`${trimSlash(cfg.baseUrl)}/models/${encodeURIComponent(model)}:generateContent`, {
        headers: { 'x-goog-api-key': cfg.apiKey },
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents: mergeRoles(messages).map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          })),
          generationConfig: { maxOutputTokens: maxTokens },
        },
      });
      const cand = data?.candidates?.[0];
      const text = (cand?.content?.parts || [])
        .filter((p) => p.text && !p.thought)
        .map((p) => p.text)
        .join('');
      if (!text) {
        const why = cand?.finishReason || data?.promptFeedback?.blockReason || '알 수 없음';
        throw new Error(`빈 응답 (finishReason: ${why})`);
      }
      return text;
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
