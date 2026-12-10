// Multi-AI Hub 서버: 의존성 없이 Node.js 20+ 만으로 실행
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const store = require('./lib/store');
const { PROVIDERS, LABELS, getAdapter } = require('./lib/providers');
const { MODES, runTurn, importMemoryWithAI } = require('./lib/orchestrator');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1'; // API 키 보호를 위해 기본은 내 컴퓨터에서만 접속
const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

const busy = new Set(); // 대화별 동시 실행 방지
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const isLoopbackBind = LOOPBACK.has(HOST);

// 다른 웹사이트가 내 브라우저를 통해 이 서버를 몰래 호출하는 것(CSRF · DNS 리바인딩)을 차단.
// 막지 않으면 악성 페이지가 API 주소를 바꿔 키를 빼가거나 내 요금으로 호출할 수 있다.
function guard(req) {
  const host = req.headers.host || '';
  const hostname = host.replace(/:\d+$/, '');
  if (isLoopbackBind && !LOOPBACK.has(hostname)) return '허용되지 않은 Host 입니다.';
  const origin = req.headers.origin;
  if (origin && origin !== `http://${host}` && origin !== `https://${host}`) return '다른 사이트에서 온 요청은 허용되지 않습니다.';
  if (req.headers['sec-fetch-site'] === 'cross-site') return '다른 사이트에서 온 요청은 허용되지 않습니다.';
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !(req.headers['content-type'] || '').startsWith('application/json'))
    return 'Content-Type 은 application/json 이어야 합니다.';
  return null;
}

function send(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 5 * 1024 * 1024) throw Object.assign(new Error('요청이 너무 큽니다.'), { status: 413 });
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function serveStatic(req, res) {
  const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.normalize(path.join(PUBLIC, rel === '/' ? 'index.html' : rel));
  if (!file.startsWith(PUBLIC)) return send(res, 403, { error: 'forbidden' });
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern}$`), handler });

// ----- 설정 -----
route('GET', '/api/config', () => ({ ...store.publicConfig(), labels: LABELS, modes: MODES }));
route('POST', '/api/config', ({ body }) => {
  const patch = {};
  for (const k of ['globalInstructions', 'autoMemory', 'memoryProvider', 'maxTokens']) if (k in body) patch[k] = body[k];
  if (body.providers) {
    patch.providers = {};
    for (const p of PROVIDERS) {
      const v = body.providers[p];
      if (!v) continue;
      const out = {};
      for (const k of ['model', 'baseUrl', 'instructions']) if (typeof v[k] === 'string') out[k] = v[k].trim();
      // 새 키를 입력한 경우에만 교체 (마스킹 값 "abcd…wxyz" 는 무시), clearKey 로 삭제
      if (v.clearKey) out.apiKey = '';
      else if (typeof v.apiKey === 'string' && v.apiKey.trim() && !v.apiKey.includes('…')) out.apiKey = v.apiKey.trim();
      patch.providers[p] = out;
    }
  }
  store.saveConfig(patch);
  return { ...store.publicConfig(), labels: LABELS, modes: MODES };
});
route('GET', '/api/models/(\\w+)', async ({ params }) => {
  const p = params[0];
  const cfg = store.getConfig().providers[p];
  if (!cfg) throw Object.assign(new Error('알 수 없는 제공자'), { status: 404 });
  if (!cfg.apiKey) throw Object.assign(new Error(`${LABELS[p]} API 키를 먼저 저장하세요.`), { status: 400 });
  return { models: await getAdapter(p).models(cfg) };
});
route('POST', '/api/test/(\\w+)', async ({ params }) => {
  const p = params[0];
  const cfg = store.getConfig().providers[p];
  if (!cfg?.apiKey) throw Object.assign(new Error('API 키가 없습니다.'), { status: 400 });
  // 추론형 모델은 생각 토큰도 한도에 포함되므로 넉넉하게 잡음
  const { text } = await getAdapter(p).chat(cfg, { system: 'Reply briefly.', messages: [{ role: 'user', content: 'Say "OK".' }], maxTokens: 2048 });
  return { ok: true, reply: text };
});

// ----- 공유 메모리 -----
route('GET', '/api/memory', () => store.listMemory());
route('POST', '/api/memory', ({ body }) => store.addMemories([body.text], body.source || 'manual'));
route('PUT', '/api/memory/([\\w-]+)', ({ params, body }) => store.updateMemory(params[0], body) || Promise.reject(Object.assign(new Error('없음'), { status: 404 })));
route('DELETE', '/api/memory/([\\w-]+)', ({ params }) => ({ ok: store.deleteMemory(params[0]) }));
route('POST', '/api/memory/import', async ({ body }) => {
  const source = String(body.source || 'other').slice(0, 40);
  const text = String(body.text || '');
  if (body.useAI) return { added: await importMemoryWithAI(text, source) };
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*([-*•·]|\d+[.)])\s*/, '').trim())
    .filter((l) => l.length > 1);
  return { added: store.addMemories(lines, `import:${source}`) };
});
route('GET', '/api/memory/export', () => store.listMemory());

// ----- 대화 -----
route('GET', '/api/conversations', () => store.listConversations());
route('POST', '/api/conversations', () => store.createConversation());
route('GET', '/api/conversations/([\\w-]+)', ({ params }) => store.getConversation(params[0]) || Promise.reject(Object.assign(new Error('없음'), { status: 404 })));
route('DELETE', '/api/conversations/([\\w-]+)', ({ params }) => ({ ok: store.deleteConversation(params[0]) }));
route('PATCH', '/api/conversations/([\\w-]+)', ({ params, body }) => {
  const c = store.getConversation(params[0]);
  if (!c) throw Object.assign(new Error('없음'), { status: 404 });
  if (typeof body.title === 'string') c.title = body.title.slice(0, 100);
  store.saveConversation(c);
  return c;
});

// 채팅: NDJSON 스트림으로 각 AI 응답이 도착하는 대로 전송
async function chat(req, res) {
  const body = await readBody(req);
  const message = String(body.message || '').trim();
  if (!message) return send(res, 400, { error: '메시지가 비어 있습니다.' });
  const conv = (body.conversationId && store.getConversation(body.conversationId)) || store.createConversation();
  if (busy.has(conv.id)) return send(res, 409, { error: '이 대화는 아직 응답을 생성 중입니다.' });
  busy.add(conv.id);
  // 브라우저에서 "중지"를 누르거나 창을 닫으면 진행 중인 AI 호출을 모두 취소 (불필요한 요금 방지)
  const ctrl = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) ctrl.abort(new Error('client closed'));
  });
  res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-cache' });
  const emit = (ev) => {
    if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(ev)}\n`);
  };
  emit({ type: 'conversation', id: conv.id, title: conv.title });
  try {
    await runTurn(
      {
        conv,
        userMessage: message,
        mode: body.mode || 'single',
        providers: Array.isArray(body.providers) ? body.providers : ['anthropic'],
        rounds: body.rounds,
        synthesize: Boolean(body.synthesize),
        judge: body.judge,
        signal: ctrl.signal,
      },
      emit,
    );
    emit({ type: 'done', title: conv.title });
  } catch (e) {
    emit({ type: 'error', error: String(e.message || e) });
  } finally {
    busy.delete(conv.id);
    res.end();
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (!url.pathname.startsWith('/api/')) return serveStatic(req, res);
    const denied = guard(req);
    if (denied) return send(res, 403, { error: denied });
    if (req.method === 'POST' && url.pathname === '/api/chat') return await chat(req, res);
    for (const r of routes) {
      const m = r.method === req.method && url.pathname.match(r.re);
      if (!m) continue;
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      return send(res, 200, await r.handler({ params: m.slice(1), body, query: url.searchParams }));
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: String(e.message || e) });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Multi-AI Hub 실행 중 → http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
});
