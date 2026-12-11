// Google 계정 연결(OAuth 2.0) + Gemini Notebook API(구 NotebookLM, notebook.googleapis.com v1)
// API 정의(discovery revision 20261209) 기준으로 지원되는 것:
//   노트북: 만들기 · 목록 · 조회 · 이름 바꾸기 / 소스: 텍스트·마크다운 · 웹 URL · 파일 업로드(최대 200MB) · 목록 · 조회
// 아직 API에 없는 것: 노트북에 질문하기(채팅), 오디오 개요 등 결과물 생성, 삭제 → 이런 작업은 Gemini Notebook 웹에서
const crypto = require('node:crypto');
const store = require('./store');

const SCOPE = 'https://www.googleapis.com/auth/notebook';
const DEFAULTS = {
  clientId: '',
  clientSecret: '',
  refreshToken: '',
  accessToken: '',
  expiresAt: 0,
  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  notebookBaseUrl: 'https://notebook.googleapis.com',
};

const getGoogle = () => ({ ...DEFAULTS, ...(store.getConfig().google || {}) });
function saveGoogle(patch) {
  const next = { ...(store.getConfig().google || {}), ...patch };
  store.saveConfig({ google: next });
  return { ...DEFAULTS, ...next };
}

function publicGoogle() {
  const g = getGoogle();
  return {
    clientId: g.clientId,
    hasClientSecret: Boolean(g.clientSecret),
    connected: Boolean(g.refreshToken),
  };
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

// ---------- OAuth (설치형 앱 + PKCE, 로컬 주소로 리다이렉트) ----------
const pendingAuth = new Map(); // state → { verifier, redirectUri, at }

function authUrl(redirectUri) {
  const g = getGoogle();
  if (!g.clientId || !g.clientSecret) throw httpError(400, '설정에서 Google OAuth 클라이언트 ID와 비밀번호를 먼저 저장하세요.');
  const state = crypto.randomBytes(16).toString('hex');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  for (const [k, v] of pendingAuth) if (Date.now() - v.at > 10 * 60 * 1000) pendingAuth.delete(k);
  pendingAuth.set(state, { verifier, redirectUri, at: Date.now() });
  const q = new URLSearchParams({
    client_id: g.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline', // 새로고침 토큰을 받아 다시 로그인하지 않아도 되게
    prompt: 'consent',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return `${g.authUrl}?${q}`;
}

async function tokenRequest(params) {
  const g = getGoogle();
  const res = await fetch(g.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: g.clientId, client_secret: g.clientSecret, ...params }),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = httpError(res.status === 400 || res.status === 401 ? 401 : 502, `Google 인증 실패: ${data.error_description || data.error || res.status}`);
    e.oauthError = data.error;
    throw e;
  }
  return data;
}

async function handleCallback(query) {
  const state = query.get('state');
  const p = state && pendingAuth.get(state);
  if (!p) throw httpError(400, '로그인 요청이 만료되었거나 올바르지 않습니다. 앱에서 다시 연결해 주세요.');
  pendingAuth.delete(state);
  if (query.get('error')) throw httpError(400, `Google 로그인이 취소되었습니다 (${query.get('error')}).`);
  const t = await tokenRequest({ grant_type: 'authorization_code', code: query.get('code') || '', redirect_uri: p.redirectUri, code_verifier: p.verifier });
  if (!t.refresh_token) throw httpError(400, '새로고침 토큰을 받지 못했습니다. 다시 연결해 주세요.');
  saveGoogle({ refreshToken: t.refresh_token, accessToken: t.access_token, expiresAt: Date.now() + (t.expires_in - 60) * 1000 });
}

async function accessToken() {
  const g = getGoogle();
  if (!g.refreshToken) throw httpError(401, 'Google 계정이 연결되지 않았습니다. 설정에서 "Google 계정 연결"을 눌러 주세요.');
  if (g.accessToken && Date.now() < g.expiresAt) return g.accessToken;
  try {
    const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: g.refreshToken });
    saveGoogle({ accessToken: t.access_token, expiresAt: Date.now() + (t.expires_in - 60) * 1000 });
    return t.access_token;
  } catch (e) {
    if (e.oauthError === 'invalid_grant') {
      // 토큰 만료·취소 (OAuth 앱이 "테스트" 상태면 7일마다 만료됨)
      saveGoogle({ refreshToken: '', accessToken: '', expiresAt: 0 });
      throw httpError(401, 'Google 연결이 만료되었습니다. 설정에서 다시 연결해 주세요. (OAuth 앱이 "테스트" 상태면 7일마다 다시 연결해야 합니다)');
    }
    throw e;
  }
}

async function disconnect() {
  const g = getGoogle();
  if (g.refreshToken) {
    await fetch(`${g.revokeUrl}?token=${encodeURIComponent(g.refreshToken)}`, { method: 'POST', signal: AbortSignal.timeout(15000) }).catch(() => {});
  }
  saveGoogle({ refreshToken: '', accessToken: '', expiresAt: 0 });
}

// ---------- Gemini Notebook API ----------
async function nb(path, { method = 'GET', body, headers = {}, raw } = {}) {
  const g = getGoogle();
  const token = await accessToken();
  const res = await fetch(`${g.notebookBaseUrl.replace(/\/+$/, '')}/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
    body: raw || (body ? JSON.stringify(body) : undefined),
    signal: AbortSignal.timeout(5 * 60 * 1000),
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    /* JSON 아님 */
  }
  if (!res.ok) {
    let msg = data?.error?.message || text.slice(0, 300);
    if (res.status === 403 && /has not been used|disabled/i.test(msg)) msg = `Google Cloud 프로젝트에서 Gemini Notebook API(notebook.googleapis.com)를 사용 설정해 주세요. (${msg})`;
    throw httpError(res.status === 401 ? 401 : res.status >= 500 ? 502 : res.status, `Gemini Notebook: ${msg}`);
  }
  return data;
}

const nbId = (id) => {
  const v = String(id).replace(/^notebooks\//, '');
  if (!/^[\w-]+$/.test(v)) throw httpError(400, '잘못된 노트북 ID');
  return v;
};

async function listNotebooks() {
  const out = [];
  let pageToken = '';
  for (let i = 0; i < 10; i++) {
    const q = new URLSearchParams({ pageSize: '100', ...(pageToken ? { pageToken } : {}) });
    const d = await nb(`v1/notebooks?${q}`);
    out.push(...(d.notebooks || []));
    if (!(pageToken = d.nextPageToken)) break;
  }
  return out.map((n) => ({ id: n.name.replace(/^notebooks\//, ''), name: n.name, displayName: n.displayName || '(제목 없음)', createTime: n.createTime }));
}

const createNotebook = (displayName) => nb('v1/notebooks', { method: 'POST', body: { displayName: String(displayName || '새 노트북').slice(0, 200) } });

async function listSources(id) {
  const out = [];
  let pageToken = '';
  for (let i = 0; i < 10; i++) {
    const q = new URLSearchParams({ pageSize: '100', ...(pageToken ? { pageToken } : {}) });
    const d = await nb(`v1/notebooks/${nbId(id)}/sources?${q}`);
    out.push(...(d.sources || []));
    if (!(pageToken = d.nextPageToken)) break;
  }
  return out;
}

function addTextSource(id, title, content) {
  if (!String(content || '').trim()) throw httpError(400, '보낼 내용이 비어 있습니다.');
  return nb(`v1/notebooks/${nbId(id)}/sources`, {
    method: 'POST',
    body: { displayName: String(title || '메모').slice(0, 200), mimeType: 'text/markdown', textContent: { content } },
  });
}

function addUrlSource(id, url, title) {
  if (!/^https?:\/\//i.test(url || '')) throw httpError(400, 'http(s):// 로 시작하는 주소를 입력하세요.');
  return nb(`v1/notebooks/${nbId(id)}/sources`, { method: 'POST', body: { ...(title ? { displayName: title } : {}), webContent: { url } } });
}

// 파일 업로드: multipart/related (메타데이터 JSON + 파일 바이트), 최대 200MB
async function uploadSource(id, filename, mime, buf) {
  const boundary = `mah${crypto.randomBytes(12).toString('hex')}`;
  const meta = JSON.stringify({ source: { displayName: filename } });
  const raw = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mime || 'application/octet-stream'}\r\n\r\n`),
    buf,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const d = await nb(`upload/v1/notebooks/${nbId(id)}/sources:upload?uploadType=multipart`, {
    method: 'POST',
    raw,
    headers: { 'content-type': `multipart/related; boundary=${boundary}` },
  });
  return d.source || d;
}

module.exports = {
  publicGoogle,
  saveGoogle,
  authUrl,
  handleCallback,
  disconnect,
  listNotebooks,
  createNotebook,
  listSources,
  addTextSource,
  addUrlSource,
  uploadSource,
};
