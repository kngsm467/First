import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cafePickupAt, client, nextOpenDate, setupAgentWithMandate, startServer } from './helpers.js';

let ctx;
before(async () => (ctx = await startServer()));
after(async () => ctx.close());

test('API 키 없이 호출하면 401 + 해결 힌트', async () => {
  const r = await client(ctx.base).get('/v1/merchants');
  assert.equal(r.status, 401);
  assert.equal(r.body.error.code, 'agent_auth_required');
  assert.ok(r.body.error.hint);
});

test('에이전트용 문서가 열려 있다 (llms.txt, openapi.json)', async () => {
  const llms = await (await fetch(`${ctx.base}/llms.txt`)).text();
  assert.match(llms, /\/mcp/);
  const oa = await (await fetch(`${ctx.base}/openapi.json`)).json();
  assert.equal(oa.openapi, '3.1.0');
  assert.ok(oa.paths['/v1/orders']);
});

test('위임장 없이는 예약/주문 불가, 승인 전에도 불가', async () => {
  const reg = (await client(ctx.base).post('/v1/agents/register', { name: 'a', operator: 'b' })).body;
  const agent = client(ctx.base, reg.api_key);
  const mid = ctx.merchantId('데모 한식당 온기');
  const date = nextOpenDate(2, ['mon']);
  const noMandate = await agent.post('/v1/reservations', { merchant_id: mid, start_at: `${date}T18:00:00+09:00`, party_size: 2 }, { 'idempotency-key': randomUUID() });
  assert.equal(noMandate.body.error.code, 'mandate_required');

  const req = await agent.post('/v1/mandates', { user_email: 'demo@example.com', scopes: ['reserve'] });
  assert.equal(req.body.status, 'requested');
  assert.match(req.body.approve_url, /\/consent\/mdt_/);
  const pending = await agent.post('/v1/reservations', { mandate_id: req.body.mandate_id, merchant_id: mid, start_at: `${date}T18:00:00+09:00`, party_size: 2 }, { 'idempotency-key': randomUUID() });
  assert.equal(pending.status, 403);
  assert.equal(pending.body.error.code, 'mandate_requested');
});

test('예약 흐름: 빈자리 조회 → 예약 확정 → 멱등 재시도 → 취소', async () => {
  const { agent, mandateId } = await setupAgentWithMandate(ctx);
  const mid = ctx.merchantId('데모 한식당 온기');
  const date = nextOpenDate(2, ['mon']);

  const av = await agent.get(`/v1/merchants/${mid}/availability?date=${date}&party_size=4`);
  assert.equal(av.status, 200);
  const slot = av.body.slots.find((s) => s.time === '18:00');
  assert.ok(slot.bookable);
  assert.equal(slot.remaining, 24);

  const key = randomUUID();
  const body = { mandate_id: mandateId, merchant_id: mid, start_at: slot.start_at, party_size: 4, notes: '창가 자리 희망' };
  const r1 = await agent.post('/v1/reservations', body, { 'idempotency-key': key });
  assert.equal(r1.status, 201);
  assert.equal(r1.body.status, 'confirmed');

  // 네트워크 오류로 재시도 → 같은 결과, 중복 예약 없음
  const r2 = await agent.post('/v1/reservations', body, { 'idempotency-key': key });
  assert.equal(r2.body.reservation_id, r1.body.reservation_id);
  assert.equal(r2.headers.get('idempotent-replayed'), 'true');
  const av2 = await agent.get(`/v1/merchants/${mid}/availability?date=${date}&party_size=4`);
  assert.equal(av2.body.slots.find((s) => s.time === '18:00').remaining, 20);
  // 90분 점유 → 19:00 슬롯도 줄어들고 19:30 은 그대로
  assert.equal(av2.body.slots.find((s) => s.time === '19:00').remaining, 20);
  assert.equal(av2.body.slots.find((s) => s.time === '19:30').remaining, 24);

  // 같은 키로 다른 내용 → 409
  const r3 = await agent.post('/v1/reservations', { ...body, party_size: 5 }, { 'idempotency-key': key });
  assert.equal(r3.body.error.code, 'idempotency_key_reused');

  const c = await agent.post(`/v1/reservations/${r1.body.reservation_id}/cancel`, { reason: '일정 변경' });
  assert.equal(c.body.status, 'cancelled');
});

test('정원 초과 시 slot_full, 휴무일은 closed', async () => {
  const { agent, mandateId } = await setupAgentWithMandate(ctx);
  const mid = ctx.merchantId('데모 헤어 라온'); // 디자이너 3명(unit=booking)
  const date = nextOpenDate(2, ['tue']);
  const start = `${date}T15:00:00+09:00`;
  for (let i = 0; i < 3; i++) {
    const r = await agent.post('/v1/reservations', { mandate_id: mandateId, merchant_id: mid, start_at: start, party_size: 1 }, { 'idempotency-key': randomUUID() });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  const full = await agent.post('/v1/reservations', { mandate_id: mandateId, merchant_id: mid, start_at: start, party_size: 1 }, { 'idempotency-key': randomUUID() });
  assert.equal(full.status, 409);
  assert.equal(full.body.error.code, 'slot_full');

  const tuesday = nextOpenDate(2, ['sun', 'mon', 'wed', 'thu', 'fri', 'sat']);
  const closed = await agent.get(`/v1/merchants/${mid}/availability?date=${tuesday}&party_size=1`);
  assert.equal(closed.body.open, false);
});

test('보증금이 확인 기준을 넘으면 사용자 최종 확인 후 확정 + 수수료 장부 기록', async () => {
  const { agent, user, mandateId } = await setupAgentWithMandate(ctx);
  const mid = ctx.merchantId('데모 스시 하루'); // 1인 30,000원 보증금
  const date = nextOpenDate(3, ['sun']);
  const r = await agent.post('/v1/reservations', { mandate_id: mandateId, merchant_id: mid, start_at: `${date}T19:00:00+09:00`, party_size: 2 }, { 'idempotency-key': randomUUID() });
  assert.equal(r.body.status, 'awaiting_user');
  assert.equal(r.body.deposit, 60000);
  assert.ok(r.body.next_step);

  const pending = await user.get('/v1/me/pending');
  assert.ok(pending.body.reservations.some((x) => x.reservation_id === r.body.reservation_id));
  const conf = await user.post(`/v1/me/reservations/${r.body.reservation_id}/confirm`);
  assert.equal(conf.body.status, 'confirmed');

  const fee = ctx.db.prepare(`SELECT * FROM ledger WHERE ref_id=?`).get(r.body.reservation_id);
  assert.equal(fee.kind, 'fee');
  assert.equal(fee.fee, 500);
});

test('주문 흐름(쇼핑): 견적 → 주문·결제 → 재고 차감 → 가게 접수 → 취소 불가', async () => {
  const { agent, mandateId } = await setupAgentWithMandate(ctx);
  const mid = ctx.merchantId('데모 리빙 모노');
  const mug = ctx.itemId('세라믹 머그컵 350ml');
  const order = { merchant_id: mid, items: [{ item_id: mug, quantity: 2 }], fulfillment: 'shipping', address: '서울 중구 데모로 9' };

  const q = await agent.post('/v1/orders/quote', order);
  assert.equal(q.status, 200);
  assert.equal(q.body.subtotal, 24000);
  assert.equal(q.body.delivery_fee, 3000); // 30,000원 미만 → 배송비
  assert.equal(q.body.total, 27000);

  const o = await agent.post('/v1/orders', { ...order, mandate_id: mandateId, expected_total: 27000 }, { 'idempotency-key': randomUUID() });
  assert.equal(o.status, 201, JSON.stringify(o.body));
  assert.equal(o.body.status, 'paid');
  assert.equal(ctx.db.prepare('SELECT stock FROM items WHERE id=?').get(mug).stock, 38);

  const m = ctx.db.prepare('SELECT * FROM merchants WHERE id=?').get(mid);
  const merchant = client(ctx.base, ctx.seeded.merchants.find((x) => x.merchant_id === m.id).merchant_token);
  const acc = await merchant.post(`/v1/merchant/orders/${o.body.order_id}/accept`);
  assert.equal(acc.body.status, 'accepted');
  const late = await agent.post(`/v1/orders/${o.body.order_id}/cancel`, {});
  assert.equal(late.body.error.code, 'not_cancellable');

  const ov = await merchant.get('/v1/merchant/overview');
  assert.equal(ov.body.totals.gross_sales, 24000);
  assert.equal(ov.body.totals.platform_fees, 720); // 3% 예시 요율
  assert.equal(ov.body.by_agent[0].agent_name, '테스트 비서');
});

test('가격이 바뀌면 결제하지 않고 price_changed, 무료배송 기준 적용', async () => {
  const { agent, mandateId } = await setupAgentWithMandate(ctx);
  const mid = ctx.merchantId('데모 리빙 모노');
  const tumbler = ctx.itemId('스테인리스 텀블러 500ml');
  const order = { mandate_id: mandateId, merchant_id: mid, items: [{ item_id: tumbler, quantity: 2 }], fulfillment: 'shipping', address: '서울' };
  const changed = await agent.post('/v1/orders', { ...order, expected_total: 50000 }, { 'idempotency-key': randomUUID() });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error.code, 'price_changed');
  const q = await agent.post('/v1/orders/quote', order);
  assert.equal(q.body.delivery_fee, 0); // 48,000원 ≥ 30,000원
});

test('재고 부족, 최소주문금액, 미지원 수령방식', async () => {
  const { agent, mandateId } = await setupAgentWithMandate(ctx);
  const shop = ctx.merchantId('데모 리빙 모노');
  const board = ctx.itemId('원목 도마 (중)'); // 재고 2
  const oos = await agent.post('/v1/orders/quote', { merchant_id: shop, items: [{ item_id: board, quantity: 3 }], fulfillment: 'shipping', address: '서울' });
  assert.equal(oos.body.error.code, 'out_of_stock');

  const hansik = ctx.merchantId('데모 한식당 온기');
  const stew = ctx.itemId('김치찌개');
  const min = await agent.post('/v1/orders/quote', { merchant_id: hansik, items: [{ item_id: stew, quantity: 1 }], fulfillment: 'delivery', address: '서울' });
  assert.equal(min.body.error.code, 'below_min_order');

  const ship = await agent.post('/v1/orders/quote', { merchant_id: hansik, items: [{ item_id: stew, quantity: 2 }], fulfillment: 'shipping', address: '서울' });
  assert.equal(ship.body.error.code, 'fulfillment_not_supported');
});

test('위임장 한도·권한·철회가 지켜진다', async () => {
  const { agent, user, mandateId } = await setupAgentWithMandate(ctx, { scopes: ['order'], max_amount_per_tx: 10000, confirm_above: 10000 });
  const cafe = ctx.merchantId('데모 커피 빈스');
  const latte = ctx.itemId('바닐라빈 라테');
  const base = { mandate_id: mandateId, merchant_id: cafe, fulfillment: 'pickup', pickup_at: cafePickupAt() };

  const big = await agent.post('/v1/orders', { ...base, items: [{ item_id: latte, quantity: 2 }] }, { 'idempotency-key': randomUUID() });
  assert.equal(big.body.error.code, 'exceeds_tx_limit'); // 11,600원 > 10,000원

  const ok = await agent.post('/v1/orders', { ...base, items: [{ item_id: latte, quantity: 1 }] }, { 'idempotency-key': randomUUID() });
  assert.equal(ok.body.status, 'paid');
  assert.ok(ok.body.pickup_at.endsWith('+09:00'));

  const noScope = await agent.post(`/v1/orders/${ok.body.order_id}/cancel`, {});
  assert.equal(noScope.body.error.code, 'scope_not_granted');

  await user.post(`/v1/me/mandates/${mandateId}/revoke`);
  const after = await agent.post('/v1/orders', { ...base, items: [{ item_id: latte, quantity: 1 }] }, { 'idempotency-key': randomUUID() });
  assert.equal(after.body.error.code, 'mandate_revoked');

  // 사용자는 직접 취소 가능 + 감사 로그에서 에이전트 행동 확인
  const uc = await user.post(`/v1/me/orders/${ok.body.order_id}/cancel`);
  assert.equal(uc.body.refund_amount, 5800);
  const act = await user.get('/v1/me/activity');
  assert.ok(act.body.activity.some((a) => a.action === 'order.create' && a.target === ok.body.order_id));
});

test('사용자는 승인할 때 한도를 낮출 수만 있다', async () => {
  const reg = (await client(ctx.base).post('/v1/agents/register', { name: 'x', operator: 'y' })).body;
  const agent = client(ctx.base, reg.api_key);
  const user = client(ctx.base, ctx.seeded.user.user_token);
  const req = await agent.post('/v1/mandates', { user_email: 'demo@example.com', scopes: ['order'], max_amount_per_tx: 50000 });
  const ap = await user.post(`/v1/me/mandates/${req.body.mandate_id}/approve`, { max_amount_per_tx: 999999, confirm_above: 20000 });
  assert.equal(ap.body.max_amount_per_tx, 50000);
  assert.equal(ap.body.confirm_above, 20000);
  assert.equal(ap.body.status, 'active');
});

test('확인 대기 건은 기한이 지나면 자동 만료되고 재고가 돌아온다', async () => {
  const { agent, user, mandateId } = await setupAgentWithMandate(ctx, { confirm_above: 0 });
  const mid = ctx.merchantId('데모 리빙 모노');
  const cloth = ctx.itemId('린넨 행주 3장 세트');
  const before = ctx.db.prepare('SELECT stock FROM items WHERE id=?').get(cloth).stock;
  const o = await agent.post('/v1/orders', { mandate_id: mandateId, merchant_id: mid, items: [{ item_id: cloth, quantity: 3 }], fulfillment: 'shipping', address: '서울' }, { 'idempotency-key': randomUUID() });
  assert.equal(o.body.status, 'awaiting_user');
  assert.equal(ctx.db.prepare('SELECT stock FROM items WHERE id=?').get(cloth).stock, before - 3);

  // 31분 경과 시뮬레이션
  ctx.db.prepare('UPDATE orders SET created_at=? WHERE id=?').run(new Date(Date.now() - 31 * 60_000).toISOString(), o.body.order_id);
  const late = await user.post(`/v1/me/orders/${o.body.order_id}/confirm`);
  assert.equal(late.body.error.code, 'not_awaiting_user');
  assert.equal((await agent.get(`/v1/orders/${o.body.order_id}`)).body.status, 'expired');
  assert.equal(ctx.db.prepare('SELECT stock FROM items WHERE id=?').get(cloth).stock, before);
});
