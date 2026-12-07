// 에이전트·사용자·가맹점 인증
// - 에이전트: API 키(Bearer). 공개키를 등록한 에이전트는 모든 요청에 HTTP 메시지 서명(RFC 9421 부분집합,
//   Web Bot Auth 와 같은 방식, Ed25519)을 붙여야 하며, 서명 에이전트는 'signed' 등급으로 더 높은 한도를 받는다.
// - 사용자/가맹점: 데모용 Bearer 토큰(실서비스에서는 OAuth·본인인증으로 교체)
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { ApiError, newId, newSecret, nowIso, sha256 } from './util.js';
import { config } from './config.js';
import { audit } from './audit.js';

// ─────────────────────────── 에이전트 등록/인증 ───────────────────────────
export function registerAgent(db, { name, operator, contact_url, public_key }) {
  if (!name || !operator) {
    throw new ApiError(400, 'missing_fields', 'name 과 operator 는 필수입니다.', '에이전트 이름과 운영 주체(회사/개인)를 밝혀 주세요.');
  }
  let pem = null;
  if (public_key) {
    try {
      const key = createPublicKey(public_key);
      if (key.asymmetricKeyType !== 'ed25519') throw new Error('not ed25519');
      pem = key.export({ type: 'spki', format: 'pem' }).toString();
    } catch {
      throw new ApiError(400, 'invalid_public_key', 'public_key 는 Ed25519 공개키(PEM)여야 합니다.');
    }
  }
  const id = newId('agt');
  const apiKey = newSecret('ak');
  db.prepare(
    `INSERT INTO agents (id, name, operator, contact_url, api_key_hash, public_key, tier, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, name, operator, contact_url ?? null, sha256(apiKey), pem, pem ? 'signed' : 'basic', nowIso());
  audit(db, { actor_type: 'agent', actor_id: id, action: 'agent.register', detail: { name, operator, signed: !!pem } });
  return { agent_id: id, api_key: apiKey, tier: pem ? 'signed' : 'basic' };
}

const bearer = (headers) => {
  const h = headers.get('authorization') ?? '';
  return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : null;
};

/**
 * 요청을 보낸 에이전트를 식별·검증한다.
 * @param {Request} req  원본 요청
 * @param {string|null} bodyText  요청 본문(서명 검증용 Content-Digest 확인)
 */
export function authenticateAgent(db, req, bodyText) {
  const token = bearer(req.headers);
  if (!token) {
    throw new ApiError(401, 'agent_auth_required', '에이전트 API 키가 필요합니다.', 'POST /v1/agents/register 로 키를 발급받고 Authorization: Bearer <api_key> 헤더를 붙이세요.');
  }
  const agent = db.prepare('SELECT * FROM agents WHERE api_key_hash = ?').get(sha256(token));
  if (!agent) throw new ApiError(401, 'invalid_api_key', '유효하지 않은 API 키입니다.');
  if (agent.status !== 'active') throw new ApiError(403, 'agent_suspended', '정지된 에이전트입니다.');
  if (agent.public_key) verifySignature(agent, req, bodyText);
  rateLimit(agent);
  return agent;
}

// ─────────────── HTTP 메시지 서명 검증 (RFC 9421 부분집합, Ed25519) ───────────────
const REQUIRED_COMPONENTS = ['@method', '@authority', '@path'];

function parseSignatureInput(header) {
  // sig1=("@method" "@authority" "@path" "content-digest");created=1700000000;keyid="agt_x";alg="ed25519"
  const m = /^([A-Za-z0-9_-]+)=\(([^)]*)\)(.*)$/.exec(header?.trim() ?? '');
  if (!m) return null;
  const components = [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  const params = {};
  for (const p of m[3].split(';').filter(Boolean)) {
    const [k, v] = p.split('=');
    params[k.trim()] = v?.startsWith('"') ? v.slice(1, -1) : Number(v);
  }
  return { label: m[1], components, params, rawParams: `(${m[2]})${m[3]}` };
}

export function signatureBase(components, values, rawParams) {
  const lines = components.map((c) => `"${c}": ${values[c]}`);
  lines.push(`"@signature-params": ${rawParams}`);
  return lines.join('\n');
}

export const contentDigest = (body) =>
  `sha-256=:${createHash('sha256').update(body ?? '').digest('base64')}:`;

function verifySignature(agent, req, bodyText) {
  const fail = (msg) => {
    throw new ApiError(401, 'invalid_signature', msg, '서명 에이전트는 모든 요청에 Signature-Input/Signature(RFC 9421, ed25519) 헤더를 붙여야 합니다. examples/agent-demo.js 참고.');
  };
  const input = parseSignatureInput(req.headers.get('signature-input'));
  if (!input) fail('Signature-Input 헤더가 없거나 형식이 잘못되었습니다.');
  const sigMatch = new RegExp(`${input.label}=:([A-Za-z0-9+/=]+):`).exec(req.headers.get('signature') ?? '');
  if (!sigMatch) fail('Signature 헤더가 없거나 라벨이 일치하지 않습니다.');

  const hasBody = bodyText != null && bodyText.length > 0;
  const required = hasBody ? [...REQUIRED_COMPONENTS, 'content-digest'] : REQUIRED_COMPONENTS;
  for (const c of required) if (!input.components.includes(c)) fail(`서명 대상에 ${c} 가 포함되어야 합니다.`);
  if (input.params.keyid !== agent.id) fail('keyid 가 에이전트 ID 와 일치하지 않습니다.');
  if (input.params.alg && input.params.alg !== 'ed25519') fail('alg 는 ed25519 만 지원합니다.');
  const created = input.params.created;
  if (!Number.isFinite(created) || Math.abs(Date.now() / 1000 - created) > config.signatureMaxSkewSec) {
    fail('created 가 없거나 허용 시간(±5분)을 벗어났습니다.');
  }
  if (hasBody && req.headers.get('content-digest') !== contentDigest(bodyText)) {
    fail('Content-Digest 가 본문과 일치하지 않습니다.');
  }

  const url = new URL(req.url);
  const values = {
    '@method': req.method.toUpperCase(),
    '@authority': req.headers.get('host') ?? url.host,
    '@path': url.pathname,
    '@query': url.search || '?',
  };
  for (const c of input.components) {
    if (!(c in values)) {
      const v = req.headers.get(c);
      if (v == null) fail(`서명 대상 헤더 ${c} 가 요청에 없습니다.`);
      values[c] = v;
    }
  }
  const base = signatureBase(input.components, values, input.rawParams);
  const ok = cryptoVerify(null, Buffer.from(base), agent.public_key, Buffer.from(sigMatch[1], 'base64'));
  if (!ok) fail('서명 검증에 실패했습니다.');
}

// ─────────────────────────── 요청 한도(토큰 버킷) ───────────────────────────
const buckets = new Map();
function rateLimit(agent) {
  const limit = config.rateLimitPerMin[agent.tier] ?? config.rateLimitPerMin.basic;
  const now = Date.now();
  const b = buckets.get(agent.id) ?? { tokens: limit, at: now };
  b.tokens = Math.min(limit, b.tokens + ((now - b.at) / 60_000) * limit);
  b.at = now;
  if (b.tokens < 1) {
    buckets.set(agent.id, b);
    throw new ApiError(429, 'rate_limited', `분당 ${limit}회 한도를 초과했습니다.`, agent.tier === 'basic' ? '공개키를 등록해 서명 에이전트(signed)가 되면 한도가 늘어납니다.' : '잠시 후 다시 시도하세요.');
  }
  b.tokens -= 1;
  buckets.set(agent.id, b);
}
export const _resetRateLimits = () => buckets.clear();

// ─────────────────────────── 사용자 / 가맹점 ───────────────────────────
export function registerUser(db, { name, email, default_address }) {
  if (!name || !email) throw new ApiError(400, 'missing_fields', 'name 과 email 은 필수입니다.');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
    throw new ApiError(409, 'email_taken', '이미 가입된 이메일입니다.');
  }
  const id = newId('usr');
  const token = newSecret('ut');
  db.prepare('INSERT INTO users (id, name, email, token_hash, default_address, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, name, email, sha256(token), default_address ?? null, nowIso());
  audit(db, { actor_type: 'user', actor_id: id, action: 'user.register' });
  return { user_id: id, user_token: token };
}

export function authenticateUser(db, req) {
  const token = bearer(req.headers);
  const user = token && db.prepare('SELECT * FROM users WHERE token_hash = ?').get(sha256(token));
  if (!user) throw new ApiError(401, 'user_auth_required', '사용자 토큰이 필요합니다.');
  return user;
}

export function authenticateMerchant(db, req) {
  const token = bearer(req.headers);
  const m = token && db.prepare('SELECT * FROM merchants WHERE owner_token_hash = ?').get(sha256(token));
  if (!m) throw new ApiError(401, 'merchant_auth_required', '가맹점 토큰이 필요합니다.');
  return m;
}
