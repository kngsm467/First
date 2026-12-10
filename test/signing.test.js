import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { client, startServer } from './helpers.js';
import { generateAgentKeys, signRequest } from '../src/signing.js';

let ctx;
before(async () => (ctx = await startServer()));
after(async () => ctx.close());

async function signedFetch(method, path, { agentId, apiKey, privateKey, body, tamper }) {
  const url = ctx.base + path;
  const text = body == null ? undefined : JSON.stringify(body);
  const sig = signRequest({ method, url, body: text, agentId, privateKey });
  const res = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', ...sig },
    body: tamper ? text.replace('demo', 'evil') : text,
  });
  return { status: res.status, body: await res.json() };
}

test('공개키를 등록한 에이전트는 signed 등급, 서명 검증 통과', async () => {
  const keys = generateAgentKeys();
  const reg = await client(ctx.base).post('/v1/agents/register', { name: '서명 비서', operator: '테스트사', public_key: keys.publicKeyPem });
  assert.equal(reg.body.tier, 'signed');
  const opts = { agentId: reg.body.agent_id, apiKey: reg.body.api_key, privateKey: keys.privateKey };

  const me = await signedFetch('GET', '/v1/agents/me', opts);
  assert.equal(me.status, 200);
  assert.equal(me.body.tier, 'signed');

  const post = await signedFetch('POST', '/v1/mandates', { ...opts, body: { user_email: 'demo@example.com', scopes: ['order'] } });
  assert.equal(post.status, 200, JSON.stringify(post.body));
});

test('API 키만 훔쳐서는 서명 에이전트로 행세할 수 없다', async () => {
  const keys = generateAgentKeys();
  const reg = (await client(ctx.base).post('/v1/agents/register', { name: 's', operator: 't', public_key: keys.publicKeyPem })).body;
  const noSig = await client(ctx.base, reg.api_key).get('/v1/agents/me');
  assert.equal(noSig.status, 401);
  assert.equal(noSig.body.error.code, 'invalid_signature');

  const other = generateAgentKeys();
  const wrongKey = await signedFetch('GET', '/v1/agents/me', { agentId: reg.agent_id, apiKey: reg.api_key, privateKey: other.privateKey });
  assert.equal(wrongKey.status, 401);

  const tampered = await signedFetch('POST', '/v1/mandates', { agentId: reg.agent_id, apiKey: reg.api_key, privateKey: keys.privateKey, body: { user_email: 'demo@example.com', scopes: ['order'] }, tamper: true });
  assert.equal(tampered.status, 401);
  assert.match(tampered.body.error.message, /Content-Digest/);
});

test('가로챈 서명 요청을 그대로 다시 보내면(replay) 거부', async () => {
  const keys = generateAgentKeys();
  const reg = (await client(ctx.base).post('/v1/agents/register', { name: 's', operator: 't', public_key: keys.publicKeyPem })).body;
  const url = `${ctx.base}/v1/agents/me`;
  const headers = { authorization: `Bearer ${reg.api_key}`, ...signRequest({ method: 'GET', url, agentId: reg.agent_id, privateKey: keys.privateKey }) };
  assert.equal((await fetch(url, { headers })).status, 200);
  const replay = await fetch(url, { headers });
  assert.equal(replay.status, 401);
  assert.match((await replay.json()).error.message, /nonce/);
});

test('잘못된 공개키는 등록 거부', async () => {
  const r = await client(ctx.base).post('/v1/agents/register', { name: 's', operator: 't', public_key: 'not a key' });
  assert.equal(r.body.error.code, 'invalid_public_key');
});
