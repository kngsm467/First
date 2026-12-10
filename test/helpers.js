import { serve } from '@hono/node-server';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { seedDemo } from '../src/seed.js';
import { _resetRateLimits } from '../src/auth.js';
import { config } from '../src/config.js';

export async function startServer() {
  _resetRateLimits();
  const db = openDb(':memory:');
  const seeded = seedDemo(db);
  const app = buildApp(db);
  const server = await new Promise((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  config.publicBaseUrl = base;
  config.signupsPerHourPerIp = 1000; // 테스트는 같은 IP 에서 많이 가입한다
  config.allowInsecureWebhooks = true; // 테스트 웹훅 수신 서버는 http://127.0.0.1
  // 배달 테스트가 실행 시각(새벽 등)에 좌우되지 않도록 한식당의 포장·배달 영업시간 제한은 뺀다
  db.prepare(`UPDATE merchants SET delivery_config = json_remove(delivery_config, '$.hours') WHERE name = '데모 한식당 온기'`).run();
  const merchantId = (name) => db.prepare('SELECT id FROM merchants WHERE name = ?').get(name).id;
  const itemId = (name) => db.prepare('SELECT id FROM items WHERE name = ?').get(name).id;
  return { db, base, seeded, merchantId, itemId, close: () => new Promise((r) => server.close(r)) };
}

export function client(base, token) {
  const call = async (method, path, body, extraHeaders = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...extraHeaders },
      body: body == null ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json(), headers: res.headers };
  };
  return {
    get: (p, h) => call('GET', p, null, h),
    post: (p, b, h) => call('POST', p, b ?? {}, h),
    put: (p, b, h) => call('PUT', p, b, h),
  };
}

/** 오늘(KST)로부터 daysAhead 일 이후 중 휴무일이 아닌 첫 날짜 */
export function nextOpenDate(daysAhead, closedDays = []) {
  const W = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  for (let i = daysAhead; i < daysAhead + 14; i++) {
    const d = new Date(Date.now() + 9 * 3600_000 + i * 86400_000);
    if (!closedDays.includes(W[d.getUTCDay()])) return d.toISOString().slice(0, 10);
  }
  throw new Error('no open date');
}

/** 카페 영업시간(08~21시) 안의 내일 픽업 시각 — 실행 시각과 무관하게 통과 */
export const cafePickupAt = () => `${nextOpenDate(1)}T10:00:00+09:00`;

/** 에이전트 등록 + 사용자 위임장 요청·승인까지 한 번에 */
export async function setupAgentWithMandate(ctx, mandateInput = {}) {
  const anon = client(ctx.base);
  const reg = (await anon.post('/v1/agents/register', { name: '테스트 비서', operator: '테스트사' })).body;
  const agent = client(ctx.base, reg.api_key);
  const user = client(ctx.base, ctx.seeded.user.user_token);
  const req = await agent.post('/v1/mandates', { user_email: 'demo@example.com', scopes: ['reserve', 'order', 'cancel'], ...mandateInput });
  if (req.status !== 200) throw new Error(JSON.stringify(req.body));
  await user.post(`/v1/me/mandates/${req.body.mandate_id}/approve`, {});
  return { reg, agent, user, mandateId: req.body.mandate_id };
}
