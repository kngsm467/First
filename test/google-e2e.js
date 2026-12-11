// Google 계정 연결(OAuth+PKCE) · Gemini Notebook API · Gemini Google 검색 연동 검증 (가짜 Google 서버 사용)
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert');
const { spawn } = require('node:child_process');

const MOCK_PORT = 3921;
const APP_PORT = 3922;
const APP = `http://127.0.0.1:${APP_PORT}`;
const log = { token: [], nb: [], gemini: [], revoked: 0 };
let challenge = '';
let tokenSerial = 0;
let failRefresh = false;
let shortTokens = false;
const notebooks = [
  { name: 'notebooks/nb1', displayName: '투자 리서치', createTime: '2026-12-01T00:00:00Z' },
  { name: 'notebooks/nb2', displayName: '논문 정리', createTime: '2026-12-02T00:00:00Z' },
  { name: 'notebooks/nb3', displayName: '여행 계획', createTime: '2026-12-03T00:00:00Z' },
];
const sources = [];

const mock = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  const out = (o, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(o));
  };
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/token') {
    const p = new URLSearchParams(raw.toString());
    log.token.push(Object.fromEntries(p));
    if (p.get('grant_type') === 'authorization_code') {
      const ok = crypto.createHash('sha256').update(p.get('code_verifier') || '').digest('base64url') === challenge;
      if (!ok || p.get('code') !== 'good-code') return out({ error: 'invalid_grant' }, 400);
      return out({ access_token: `at-${++tokenSerial}`, refresh_token: 'rt-1', expires_in: shortTokens ? 61 : 3600 });
    }
    if (failRefresh) return out({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
    return out({ access_token: `at-${++tokenSerial}`, expires_in: 3600 });
  }
  if (url.pathname === '/revoke') {
    log.revoked++;
    return out({});
  }
  if (url.pathname.startsWith('/nb/')) {
    log.nb.push({ method: req.method, path: url.pathname + url.search, auth: req.headers.authorization, ct: req.headers['content-type'], raw });
    if (!/^Bearer at-\d+$/.test(req.headers.authorization || '')) return out({ error: { message: 'unauthenticated' } }, 401);
    const p = url.pathname.slice(3);
    if (p === '/v1/notebooks' && req.method === 'GET') {
      // 2페이지로 나눠 응답 → 페이지 넘김 검증
      return url.searchParams.get('pageToken') === 'p2' ? out({ notebooks: notebooks.slice(2) }) : out({ notebooks: notebooks.slice(0, 2), nextPageToken: 'p2' });
    }
    if (p === '/v1/notebooks' && req.method === 'POST') {
      const n = { name: `notebooks/nb${notebooks.length + 1}`, displayName: JSON.parse(raw).displayName, createTime: new Date().toISOString() };
      notebooks.push(n);
      return out(n);
    }
    let m = p.match(/^\/v1\/notebooks\/([\w-]+)\/sources$/);
    if (m && req.method === 'POST') {
      const s = { ...JSON.parse(raw), name: `notebooks/${m[1]}/sources/s${sources.length + 1}`, state: 'PROCESSING' };
      sources.push(s);
      return out(s);
    }
    if (m && req.method === 'GET') return out({ sources: sources.filter((s) => s.name.startsWith(`notebooks/${m[1]}/`)) });
    m = p.match(/^\/upload\/v1\/notebooks\/([\w-]+)\/sources:upload$/);
    if (m && req.method === 'POST') {
      const s = { name: `notebooks/${m[1]}/sources/s${sources.length + 1}`, displayName: 'report.pdf', state: 'PROCESSING' };
      sources.push(s);
      return out({ source: s });
    }
    return out({ error: { message: 'not found' } }, 404);
  }
  if (url.pathname.includes(':generateContent')) {
    const j = JSON.parse(raw);
    log.gemini.push(j);
    const cand = { content: { parts: [{ text: '오늘 코스피는 상승 마감했습니다.' }] }, finishReason: 'STOP' };
    if (j.tools) cand.groundingMetadata = { groundingChunks: [{ web: { uri: 'https://news.example/a', title: '뉴스 A' } }, { web: { uri: 'https://news.example/a', title: '중복' } }, { web: { uri: 'https://news.example/b', title: '뉴스 B' } }] };
    return out({ candidates: [cand], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } });
  }
  if (url.pathname.includes('/messages')) return out({ content: [{ type: 'text', text: '[]' }], stop_reason: 'end_turn' });
  out({}, 404);
});

const api = async (p, init = {}) => {
  const res = await fetch(APP + p, { ...init, headers: { 'content-type': 'application/json', ...(init.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
};
const post = (p, body) => api(p, { method: 'POST', body: JSON.stringify(body) });

(async () => {
  await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));
  const M = `http://127.0.0.1:${MOCK_PORT}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-ai-google-'));
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      autoMemory: false,
      providers: {
        gemini: { apiKey: 'gm-test', model: 'gemini-test', baseUrl: `${M}/gemini` },
        anthropic: { apiKey: 'sk-ant-test', model: 'claude-test', baseUrl: `${M}/anthropic` },
      },
      google: { authUrl: `${M}/auth`, tokenUrl: `${M}/token`, revokeUrl: `${M}/revoke`, notebookBaseUrl: `${M}/nb` },
    }),
  );
  const app = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(APP_PORT), MULTI_AI_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((r) => app.stdout.once('data', r));

  try {
    // 1) 클라이언트 정보 없이 연결 시도 → 안내
    let r = await api('/api/google/auth-url');
    assert.strictEqual(r.status, 400);
    assert.match(r.data.error, /클라이언트 ID/);

    // 2) 클라이언트 ID/비밀번호 저장 — 비밀번호는 화면 설정 응답에 노출되지 않아야 함
    r = await post('/api/config', { google: { clientId: 'cid.apps.googleusercontent.com', clientSecret: 'GOCSPX-secret' } });
    assert.strictEqual(r.data.google.hasClientSecret, true);
    assert.strictEqual(r.data.google.connected, false);
    assert.ok(!JSON.stringify(r.data).includes('GOCSPX-secret'), '클라이언트 비밀번호 노출');

    // 3) 로그인 주소: PKCE · offline · 로컬 리다이렉트
    r = await api('/api/google/auth-url');
    const auth = new URL(r.data.url);
    assert.strictEqual(auth.origin + auth.pathname, `${M}/auth`);
    assert.strictEqual(auth.searchParams.get('redirect_uri'), `${APP}/oauth/google/callback`);
    assert.strictEqual(auth.searchParams.get('scope'), 'https://www.googleapis.com/auth/notebook');
    assert.strictEqual(auth.searchParams.get('access_type'), 'offline');
    assert.strictEqual(auth.searchParams.get('code_challenge_method'), 'S256');
    challenge = auth.searchParams.get('code_challenge');
    const state = auth.searchParams.get('state');

    // 4) 위조된 state 는 거부
    let cb = await fetch(`${APP}/oauth/google/callback?state=forged&code=good-code`);
    assert.strictEqual(cb.status, 400);

    // 5) 정상 콜백 → 토큰 저장 (Google 에서 돌아오는 요청은 cross-site 여도 허용돼야 함)
    shortTokens = true;
    cb = await fetch(`${APP}/oauth/google/callback?state=${state}&code=good-code`, { headers: { 'sec-fetch-site': 'cross-site' } });
    assert.strictEqual(cb.status, 200, await cb.text());
    assert.strictEqual(log.token.at(-1).redirect_uri, `${APP}/oauth/google/callback`);
    // 같은 state 재사용 불가
    cb = await fetch(`${APP}/oauth/google/callback?state=${state}&code=good-code`);
    assert.strictEqual(cb.status, 400);

    r = await api('/api/config');
    assert.strictEqual(r.data.google.connected, true);
    assert.ok(!/rt-1|at-1/.test(JSON.stringify(r.data)), '토큰이 화면 설정 응답에 노출됨');

    // 6) 노트북 목록 (페이지 넘김 포함)
    r = await api('/api/notebook/notebooks');
    assert.deepStrictEqual(r.data.map((n) => n.id), ['nb1', 'nb2', 'nb3']);
    assert.strictEqual(log.nb[0].auth, 'Bearer at-1');

    // 7) 접근 토큰 만료 → 새로고침 토큰으로 자동 갱신
    await new Promise((res) => setTimeout(res, 1100));
    r = await api('/api/notebook/notebooks');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(log.token.at(-1).grant_type, 'refresh_token');
    assert.strictEqual(log.nb.at(-1).auth, 'Bearer at-2');

    // 8) 노트북 만들기
    r = await post('/api/notebook/notebooks', { displayName: '멀티 AI 토론 기록' });
    assert.strictEqual(r.data.name, 'notebooks/nb4');

    // 9) 텍스트 · 웹 주소 소스
    r = await post('/api/notebook/notebooks/nb4/sources', { type: 'text', title: 'Claude 답변', content: '## 내용' });
    assert.deepStrictEqual(sources.at(-1).textContent, { content: '## 내용' });
    assert.strictEqual(sources.at(-1).mimeType, 'text/markdown');
    r = await post('/api/notebook/notebooks/nb4/sources', { type: 'url', url: 'https://www.youtube.com/watch?v=abc' });
    assert.deepStrictEqual(sources.at(-1).webContent, { url: 'https://www.youtube.com/watch?v=abc' });
    r = await post('/api/notebook/notebooks/nb4/sources', { type: 'url', url: 'javascript:alert(1)' });
    assert.strictEqual(r.status, 400);

    // 10) Gemini Google 검색 연동 + 대화 전체를 노트북으로
    await post('/api/config', { providers: { gemini: { webSearch: true } } });
    const ev = (
      await (
        await fetch(`${APP}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '오늘 코스피 어때?', mode: 'single', providers: ['gemini'] }) })
      ).text()
    )
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.deepStrictEqual(log.gemini.at(-1).tools, [{ google_search: {} }], '검색 도구가 요청에 없음');
    const ans = ev.find((e) => e.type === 'message').message.content;
    assert.match(ans, /Google 검색 출처/);
    assert.strictEqual((ans.match(/news\.example\/a/g) || []).length, 1, '중복 출처 제거 안 됨');
    const convId = ev.find((e) => e.type === 'conversation').id;
    const turnId = ev.find((e) => e.type === 'turn').turn.id;

    r = await post('/api/notebook/notebooks/nb4/sources', { type: 'conversation', conversationId: convId });
    const md = sources.at(-1).textContent.content;
    assert.match(md, /## 질문/);
    assert.match(md, /### Gemini \(gemini-test\)/);
    assert.match(md, /코스피는 상승/);
    r = await post('/api/notebook/notebooks/nb4/sources', { type: 'turn', conversationId: convId, turnId });
    assert.match(sources.at(-1).displayName, /^Q\. 오늘 코스피/);

    // 11) 파일 업로드 (multipart/related)
    const pdf = Buffer.from('%PDF-1.4 fake pdf bytes');
    let up = await fetch(`${APP}/api/notebook/notebooks/nb4/upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent('보고서.pdf'), 'x-file-type': 'application/pdf' },
      body: pdf,
    });
    assert.strictEqual(up.status, 200);
    const last = log.nb.at(-1);
    assert.match(last.path, /^\/nb\/upload\/v1\/notebooks\/nb4\/sources:upload\?uploadType=multipart$/);
    assert.match(last.ct, /^multipart\/related; boundary=/);
    const body = last.raw.toString();
    assert.ok(body.includes('{"source":{"displayName":"보고서.pdf"}}') && body.includes('Content-Type: application/pdf') && body.includes('%PDF-1.4 fake pdf bytes'));
    // 다른 사이트가 보낼 수 있는 형식(text/plain)으로는 업로드 불가
    up = await fetch(`${APP}/api/notebook/notebooks/nb4/upload`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
    assert.strictEqual(up.status, 403);

    // 12) 소스 목록
    r = await api('/api/notebook/notebooks/nb4/sources');
    assert.strictEqual(r.data.length, 5); // 텍스트·URL·대화·질문·파일 (javascript: 주소는 거부됨)

    // 13) 새로고침 토큰 만료/취소 → 연결 해제 상태로 전환 + 안내
    failRefresh = true;
    const cfgFile = path.join(dataDir, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    cfg.google.expiresAt = 0;
    fs.writeFileSync(cfgFile, JSON.stringify(cfg));
    r = await api('/api/notebook/notebooks');
    assert.strictEqual(r.status, 401);
    assert.match(r.data.error, /다시 연결/);
    assert.strictEqual((await api('/api/config')).data.google.connected, false);

    // 14) 연결 해제 시 토큰 폐기 요청
    cfg.google.refreshToken = 'rt-again';
    fs.writeFileSync(cfgFile, JSON.stringify(cfg));
    r = await post('/api/google/disconnect', {});
    assert.strictEqual(log.revoked, 1);
    assert.strictEqual(r.data.google.connected, false);

    console.log('✅ Google · Gemini Notebook 테스트 통과');
  } finally {
    app.kill();
    mock.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error('❌', e);
  process.exit(1);
});
