// HTTP 앱: REST API(/v1), MCP(/mcp), 에이전트용 문서(/llms.txt, /openapi.json), 사용자 동의 화면, 사장님 대시보드
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { ApiError } from './util.js';
import { authenticateAgent, authenticateMerchant, authenticateUser, rateLimitSignup, registerAgent, registerUser } from './auth.js';
import { setWebhook } from './events.js';
import { runAgentOp } from './ops.js';
import { buildMcpServer } from './mcp.js';
import { decideMandate, getMandate, listMandatesForUser, publicMandate, revokeMandate } from './mandates.js';
import { cancelReservation, confirmReservationByUser, listReservationsForMerchant, merchantCloseReservation } from './reservations.js';
import { cancelOrder, confirmOrderByUser, listOrdersForMerchant, merchantUpdateOrder } from './orders.js';
import { activityForUser, merchantOverview, pendingForUser, registerMerchant, updateMerchantSettings, upsertItems } from './merchants.js';
import { buildOpenApi } from './openapi.js';
import { config } from './config.js';
import { expireStaleHolds } from './holds.js';

const page = (name) => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');

export function buildApp(db) {
  const app = new Hono();
  const pages = { consent: page('consent.html'), dashboard: page('dashboard.html'), me: page('me.html'), index: page('index.html'), llms: page('llms.txt') };

  /** 가입 남용 방지용 클라이언트 IP (프록시 뒤라면 TRUST_PROXY=true) */
  const clientIp = (c) =>
    (config.trustProxy && c.req.header('x-forwarded-for')?.split(',')[0].trim()) || c.env?.incoming?.socket?.remoteAddress || 'unknown';
  const signup = (c) => rateLimitSignup(clientIp(c));

  app.onError((err, c) => {
    if (err instanceof ApiError) return c.json(err.toJSON(), err.status);
    if (err instanceof SyntaxError) return c.json({ error: { code: 'invalid_json', message: '요청 본문이 올바른 JSON 이 아닙니다.' } }, 400);
    console.error(err);
    return c.json({ error: { code: 'internal_error', message: '서버 오류가 발생했습니다. 같은 멱등성 키로 재시도해도 안전합니다.' } }, 500);
  });
  app.notFound((c) => c.json({ error: { code: 'not_found', message: `${c.req.method} ${c.req.path} 는 없는 경로입니다.`, hint: 'GET /openapi.json 또는 /llms.txt 를 참고하세요.' } }, 404));

  // 확인 대기 만료 처리(요청마다 가볍게 실행 — 별도 스케줄러 불필요)
  app.use('/v1/*', async (c, next) => {
    expireStaleHolds(db);
    await next();
  });

  const bodyText = async (c) => (['GET', 'HEAD', 'DELETE'].includes(c.req.method) ? null : await c.req.text());
  const parse = (text) => (text ? JSON.parse(text) : {});

  /** 에이전트 인증(+서명 검증) 후 작업 실행 */
  const agentRoute = (opName, argsFrom) => async (c) => {
    const text = await bodyText(c);
    const agent = authenticateAgent(db, c.req.raw, text);
    const args = argsFrom(c, parse(text));
    const out = runAgentOp(db, agent, opName, args, c.req.header('idempotency-key'));
    if (out.replayed) c.header('Idempotent-Replayed', 'true');
    return c.json(out.body, out.status);
  };
  const q = (c) => c.req.query();

  // ── 공개 문서 ──
  app.get('/', (c) => c.html(pages.index));
  app.get('/llms.txt', (c) => c.text(pages.llms.replaceAll('{{BASE}}', config.publicBaseUrl)));
  app.get('/openapi.json', (c) => c.json(buildOpenApi(config.publicBaseUrl)));
  app.get('/health', (c) => c.json({ ok: true }));

  // ── 에이전트 ──
  app.post('/v1/agents/register', async (c) => {
    signup(c);
    return c.json(registerAgent(db, parse(await c.req.text())), 201);
  });
  app.put('/v1/agents/me/webhook', async (c) => {
    const text = await bodyText(c);
    const agent = authenticateAgent(db, c.req.raw, text);
    return c.json(setWebhook(db, agent, parse(text).url));
  });
  app.get('/v1/events', agentRoute('list_events', (c) => ({ after: q(c).after, limit: q(c).limit })));
  app.get('/v1/availability', agentRoute('search_available_slots', (c) => ({ ...q(c), query: q(c).q })));
  app.get('/v1/agents/me', (c) => {
    const a = authenticateAgent(db, c.req.raw, null);
    return c.json({ agent_id: a.id, name: a.name, operator: a.operator, tier: a.tier, rate_limit_per_min: config.rateLimitPerMin[a.tier] });
  });
  app.get('/v1/merchants', agentRoute('search_merchants', (c) => ({ ...q(c), query: q(c).q })));
  app.get('/v1/merchants/:id', agentRoute('get_merchant', (c) => ({ merchant_id: c.req.param('id') })));
  app.get('/v1/merchants/:id/availability', agentRoute('check_availability', (c) => ({ merchant_id: c.req.param('id'), date: q(c).date, party_size: q(c).party_size })));
  app.get('/v1/items', agentRoute('search_items', (c) => ({ ...q(c), query: q(c).q, in_stock_only: q(c).in_stock_only === 'true' })));
  app.post('/v1/mandates', agentRoute('request_mandate', (c, b) => b));
  app.get('/v1/mandates/:id', agentRoute('get_mandate', (c) => ({ mandate_id: c.req.param('id') })));
  app.post('/v1/reservations', agentRoute('create_reservation', (c, b) => b));
  app.get('/v1/reservations/:id', agentRoute('get_reservation', (c) => ({ reservation_id: c.req.param('id') })));
  app.post('/v1/reservations/:id/cancel', agentRoute('cancel_reservation', (c, b) => ({ reservation_id: c.req.param('id'), reason: b.reason })));
  app.post('/v1/orders/quote', agentRoute('quote_order', (c, b) => b));
  app.post('/v1/orders', agentRoute('create_order', (c, b) => b));
  app.get('/v1/orders/:id', agentRoute('get_order', (c) => ({ order_id: c.req.param('id') })));
  app.post('/v1/orders/:id/cancel', agentRoute('cancel_order', (c, b) => ({ order_id: c.req.param('id'), reason: b.reason })));

  // ── MCP (Streamable HTTP, 2026-07-28 + 2025 클라이언트 무상태 호환) ──
  const mcp = createMcpHandler((ctx) => buildMcpServer(db, ctx.authInfo.extra.agent));
  app.all('/mcp', async (c) => {
    const text = await bodyText(c);
    const agent = authenticateAgent(db, c.req.raw, text);
    expireStaleHolds(db);
    return mcp.fetch(c.req.raw, {
      authInfo: { token: 'redacted', clientId: agent.id, scopes: [], extra: { agent } },
      ...(text ? { parsedBody: JSON.parse(text) } : {}),
    });
  });

  // ── 사용자(사람) ──
  const user = (c) => authenticateUser(db, c.req.raw);
  app.post('/v1/users', async (c) => {
    signup(c);
    return c.json(registerUser(db, parse(await c.req.text())), 201);
  });
  app.get('/v1/me/mandates', (c) => c.json({ mandates: listMandatesForUser(db, user(c)) }));
  app.get('/v1/me/mandates/:id', (c) => {
    const u = user(c);
    const m = getMandate(db, c.req.param('id'));
    if (!m || m.user_id !== u.id) throw new ApiError(404, 'mandate_not_found', '위임장을 찾을 수 없습니다.');
    const a = db.prepare('SELECT id, name, operator, contact_url, tier FROM agents WHERE id=?').get(m.agent_id);
    return c.json({ ...publicMandate(m), agent: a });
  });
  app.post('/v1/me/mandates/:id/approve', async (c) => c.json(decideMandate(db, user(c), c.req.param('id'), 'approve', parse(await c.req.text()))));
  app.post('/v1/me/mandates/:id/deny', (c) => c.json(decideMandate(db, user(c), c.req.param('id'), 'deny')));
  app.post('/v1/me/mandates/:id/revoke', (c) => c.json(revokeMandate(db, user(c), c.req.param('id'))));
  app.get('/v1/me/pending', (c) => c.json(pendingForUser(db, user(c))));
  app.get('/v1/me/activity', (c) => c.json({ activity: activityForUser(db, user(c)) }));
  app.post('/v1/me/orders/:id/confirm', (c) => c.json(confirmOrderByUser(db, user(c), c.req.param('id'))));
  app.post('/v1/me/reservations/:id/confirm', (c) => c.json(confirmReservationByUser(db, user(c), c.req.param('id'))));
  app.post('/v1/me/orders/:id/cancel', (c) => {
    const u = user(c);
    return c.json(cancelOrder(db, { type: 'user', id: u.id }, c.req.param('id'), 'user_cancel'));
  });
  app.post('/v1/me/reservations/:id/cancel', (c) => {
    const u = user(c);
    return c.json(cancelReservation(db, { type: 'user', id: u.id }, c.req.param('id'), 'user_cancel'));
  });

  // ── 가맹점(사장님) ──
  const merchant = (c) => authenticateMerchant(db, c.req.raw);
  app.post('/v1/merchants/register', async (c) => {
    signup(c);
    return c.json(registerMerchant(db, parse(await c.req.text())), 201);
  });
  app.patch('/v1/merchant/settings', async (c) => {
    const m = merchant(c);
    return c.json(updateMerchantSettings(db, m, parse(await c.req.text())));
  });
  app.put('/v1/merchant/items', async (c) => {
    const m = merchant(c);
    return c.json({ items: upsertItems(db, m, parse(await c.req.text()).items) });
  });
  app.get('/v1/merchant/overview', (c) => c.json(merchantOverview(db, merchant(c))));
  app.get('/v1/merchant/reservations', (c) => c.json({ reservations: listReservationsForMerchant(db, merchant(c).id, c.req.query('date')) }));
  app.get('/v1/merchant/orders', (c) => c.json({ orders: listOrdersForMerchant(db, merchant(c).id) }));
  app.post('/v1/merchant/orders/:id/:action', (c) => c.json(merchantUpdateOrder(db, merchant(c), c.req.param('id'), c.req.param('action'))));
  app.post('/v1/merchant/reservations/:id/:action', (c) => c.json(merchantCloseReservation(db, merchant(c), c.req.param('id'), c.req.param('action'))));

  // ── 화면 ──
  app.get('/consent/:id', (c) => c.html(pages.consent));
  app.get('/dashboard', (c) => c.html(pages.dashboard));
  app.get('/me', (c) => c.html(pages.me));

  return app;
}
