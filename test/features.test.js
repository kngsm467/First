import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { cafePickupAt, client, nextOpenDate, setupAgentWithMandate, startServer } from './helpers.js';
import { deliverPending, verifyWebhook } from '../src/events.js';
import { config } from '../src/config.js';
import { _resetRateLimits } from '../src/auth.js';

let ctx;
before(async () => (ctx = await startServer()));
after(async () => ctx.close());

const merchantClient = (name) => {
  const id = ctx.merchantId(name);
  return client(ctx.base, ctx.seeded.merchants.find((m) => m.merchant_id === id).merchant_token);
};
const idem = () => ({ 'idempotency-key': randomUUID() });
const yesterdayKst = (time) => `${new Date(Date.now() + 9 * 3600_000 - 86400_000).toISOString().slice(0, 10)}T${time}:00+09:00`;

test('여러 가게 빈자리를 한 번에: 희망 시각에 가까운 순', async () => {
  const { agent } = await setupAgentWithMandate(ctx);
  const date = nextOpenDate(3, ['mon', 'sun']); // 한식당(월 휴무)·스시(일 휴무) 둘 다 여는 날
  const r = await agent.get(`/v1/availability?date=${date}&time=19:00&party_size=2&category=restaurant`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const names = r.body.results.map((x) => x.name);
  assert.ok(names.includes('데모 한식당 온기') && names.includes('데모 스시 하루'));
  for (const m of r.body.results) assert.equal(m.slots[0].time, '19:00');
  const sushi = r.body.results.find((x) => x.name === '데모 스시 하루');
  assert.equal(sushi.deposit_total, 60000);
  assert.equal(sushi.free_cancel_hours, 48);
  assert.ok(!names.includes('데모 헤어 라온')); // category 필터
});

test('상태 변경 알림 피드: 위임장 승인 → 결제 → 가게 접수가 순서대로 쌓인다', async () => {
  const { agent, mandateId } = await setupAgentWithMandate(ctx);
  const cafe = ctx.merchantId('데모 커피 빈스');
  const o = await agent.post('/v1/orders', { mandate_id: mandateId, merchant_id: cafe, items: [{ item_id: ctx.itemId('카페라테'), quantity: 1 }], fulfillment: 'pickup', pickup_at: cafePickupAt() }, idem());
  await merchantClient('데모 커피 빈스').post(`/v1/merchant/orders/${o.body.order_id}/accept`);

  const feed = await agent.get('/v1/events?after=0');
  assert.deepEqual(feed.body.events.map((e) => e.type), ['mandate.approved', 'order.paid', 'order.accepted']);
  assert.equal(feed.body.events[2].data.order_id, o.body.order_id);

  const next = await agent.get(`/v1/events?after=${feed.body.next_after}`);
  assert.equal(next.body.events.length, 0);
  assert.equal(next.body.next_after, feed.body.next_after);
});

test('웹훅: HMAC 서명으로 전송, 실패하면 나중에 재시도', async () => {
  const received = [];
  let failFirst = true;
  const hook = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (failFirst) {
        failFirst = false;
        res.writeHead(500).end();
        return;
      }
      received.push({ body, sig: req.headers['x-webhook-signature'] });
      res.writeHead(200).end();
    });
  });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  try {
    const { agent, mandateId } = await setupAgentWithMandate(ctx);
    const reg = await agent.put('/v1/agents/me/webhook', { url: `http://127.0.0.1:${hook.address().port}/hook` });
    assert.match(reg.body.webhook_secret, /^whsec_/);

    const shop = ctx.merchantId('데모 리빙 모노');
    await agent.post('/v1/orders', { mandate_id: mandateId, merchant_id: shop, items: [{ item_id: ctx.itemId('린넨 행주 3장 세트'), quantity: 1 }], fulfillment: 'shipping', address: '서울' }, idem());

    await deliverPending(ctx.db); // 1차: 500 → 재시도 예약
    assert.equal(received.length, 0);
    const pending = ctx.db.prepare(`SELECT * FROM events WHERE type='order.paid' ORDER BY seq DESC LIMIT 1`).get();
    assert.equal(pending.delivery, 'pending');
    assert.equal(pending.attempts, 1);
    assert.equal(pending.last_error, 'HTTP 500');

    await deliverPending(ctx.db, { now: Date.now() + 11_000 }); // 10초 뒤 재시도 → 성공
    assert.equal(received.length, 1);
    const evt = JSON.parse(received[0].body);
    assert.equal(evt.type, 'order.paid');
    assert.ok(verifyWebhook(reg.body.webhook_secret, received[0].body, received[0].sig));
    assert.ok(!verifyWebhook('whsec_wrong', received[0].body, received[0].sig));
    assert.equal(ctx.db.prepare('SELECT delivery FROM events WHERE seq=?').get(pending.seq).delivery, 'delivered');
  } finally {
    hook.close();
  }
});

test('웹훅 주소 검사: 운영 모드에서는 https 공인 주소만', async () => {
  const { agent } = await setupAgentWithMandate(ctx);
  config.allowInsecureWebhooks = false;
  try {
    for (const url of ['http://example.com/h', 'https://127.0.0.1/h', 'https://10.1.2.3/h', 'https://192.168.0.5/h', 'https://localhost/h', 'https://[::1]/h']) {
      const r = await agent.put('/v1/agents/me/webhook', { url });
      assert.equal(r.body.error?.code, 'invalid_webhook_url', url);
    }
    assert.equal((await agent.put('/v1/agents/me/webhook', { url: 'https://hooks.example.com/agent' })).status, 200);
    assert.equal((await agent.put('/v1/agents/me/webhook', { url: null })).body.webhook_url, null);
  } finally {
    config.allowInsecureWebhooks = true;
  }
});

test('가게 일시 중지: 새 주문·예약은 막고, 기존 건 취소와 재개는 가능', async () => {
  const { agent, mandateId } = await setupAgentWithMandate(ctx);
  const cafe = ctx.merchantId('데모 커피 빈스');
  const owner = merchantClient('데모 커피 빈스');
  const order = { mandate_id: mandateId, merchant_id: cafe, items: [{ item_id: ctx.itemId('아메리카노'), quantity: 1 }], fulfillment: 'pickup', pickup_at: cafePickupAt() };
  const before = await agent.post('/v1/orders', order, idem());
  assert.equal(before.body.status, 'paid');

  const p = await owner.put('/v1/merchant/settings', {}); // 잘못된 메서드
  assert.equal(p.status, 404);
  const paused = await fetch(`${ctx.base}/v1/merchant/settings`, { method: 'PATCH', headers: { authorization: `Bearer ${ctx.seeded.merchants.find((m) => m.merchant_id === cafe).merchant_token}`, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'paused' }) });
  assert.equal((await paused.json()).accepting, false);

  const blocked = await agent.post('/v1/orders', order, idem());
  assert.equal(blocked.body.error.code, 'merchant_paused');
  const listed = await agent.get('/v1/merchants?capability=pickup');
  assert.ok(!listed.body.merchants.some((m) => m.merchant_id === cafe));
  assert.equal((await agent.get(`/v1/merchants/${cafe}`)).body.accepting, false);
  const cancel = await agent.post(`/v1/orders/${before.body.order_id}/cancel`, {});
  assert.equal(cancel.body.status, 'cancelled');

  await fetch(`${ctx.base}/v1/merchant/settings`, { method: 'PATCH', headers: { authorization: `Bearer ${ctx.seeded.merchants.find((m) => m.merchant_id === cafe).merchant_token}`, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'active' }) });
  assert.equal((await agent.post('/v1/orders', order, idem())).body.status, 'paid');
});

test('가게 설정 변경: 정책·배송비 수정, 모르는 항목은 거부', async () => {
  const token = ctx.seeded.merchants.find((m) => m.merchant_id === ctx.merchantId('데모 리빙 모노')).merchant_token;
  const patch = (body) => fetch(`${ctx.base}/v1/merchant/settings`, { method: 'PATCH', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const bad = await patch({ owner_token_hash: 'x' });
  assert.equal(bad.error.code, 'unknown_fields');
  const ok = await patch({ delivery_config: { shipping: { fee: 2500, free_over: 50000 } } });
  assert.equal(ok.fulfillment.shipping.fee, 2500);
  const { agent } = await setupAgentWithMandate(ctx);
  const q = await agent.post('/v1/orders/quote', { merchant_id: ctx.merchantId('데모 리빙 모노'), items: [{ item_id: ctx.itemId('스테인리스 텀블러 500ml'), quantity: 2 }], fulfillment: 'shipping', address: '서울' });
  assert.equal(q.body.delivery_fee, 2500); // 48,000원 < 새 무료배송 기준 50,000원
});

test('노쇼: 가게가 방문 완료/노쇼로 마감, 노쇼가 쌓이면 AI 예약 제한', async () => {
  const { agent, mandateId } = await setupAgentWithMandate(ctx);
  const hansik = ctx.merchantId('데모 한식당 온기');
  const owner = merchantClient('데모 한식당 온기');
  const date = nextOpenDate(2, ['mon']);
  const book = (time) => agent.post('/v1/reservations', { mandate_id: mandateId, merchant_id: hansik, start_at: `${date}T${time}:00+09:00`, party_size: 2 }, idem());

  const r1 = (await book('12:00')).body;
  const early = await owner.post(`/v1/merchant/reservations/${r1.reservation_id}/no_show`);
  assert.equal(early.body.error.code, 'too_early');

  // 예약 시각이 지난 것으로 만든 뒤 마감
  const ids = [r1.reservation_id, (await book('13:00')).body.reservation_id, (await book('14:00')).body.reservation_id];
  ids.forEach((id, i) => ctx.db.prepare('UPDATE reservations SET start_at=? WHERE id=?').run(yesterdayKst(`1${2 + i}:00`), id));
  assert.equal((await owner.post(`/v1/merchant/reservations/${ids[0]}/complete`)).body.status, 'completed');
  assert.equal((await owner.post(`/v1/merchant/reservations/${ids[1]}/no_show`)).body.status, 'no_show');
  assert.equal((await owner.post(`/v1/merchant/reservations/${ids[2]}/no_show`)).body.status, 'no_show');

  const blocked = await book('18:00');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'no_show_limit');

  const ov = await owner.get('/v1/merchant/overview');
  const me = ov.body.by_agent.find((a) => a.no_shows === 2);
  assert.ok(me);
  assert.equal(me.no_show_rate, 66.7);

  const feed = await agent.get('/v1/events?after=0');
  assert.ok(feed.body.events.some((e) => e.type === 'reservation.no_show'));

  // 노쇼 기록이 있어도 노쇼 제한이 없는 가게는 예약 가능
  const salon = ctx.merchantId('데모 헤어 라온');
  const ok = await agent.post('/v1/reservations', { mandate_id: mandateId, merchant_id: salon, start_at: `${nextOpenDate(2, ['tue'])}T11:00:00+09:00`, party_size: 1 }, idem());
  assert.equal(ok.status, 201);
  ctx.db.prepare(`UPDATE reservations SET status='cancelled' WHERE status='no_show'`).run(); // 다른 테스트에 영향 없도록 정리
});

test('위임장은 한 번만 철회된다', async () => {
  const { user, mandateId } = await setupAgentWithMandate(ctx);
  assert.equal((await user.post(`/v1/me/mandates/${mandateId}/revoke`)).body.status, 'revoked');
  assert.equal((await user.post(`/v1/me/mandates/${mandateId}/revoke`)).body.error.code, 'mandate_not_revocable');
});

test('사용자 관리 화면(/me)이 열린다', async () => {
  const html = await (await fetch(`${ctx.base}/me`)).text();
  assert.match(html, /내 AI 에이전트 관리/);
});

test('같은 주소에서 가입이 너무 많으면 429', async () => {
  const prev = config.signupsPerHourPerIp;
  config.signupsPerHourPerIp = 2;
  _resetRateLimits();
  try {
    const anon = client(ctx.base);
    assert.equal((await anon.post('/v1/agents/register', { name: 'a', operator: 'b' })).status, 201);
    assert.equal((await anon.post('/v1/agents/register', { name: 'a', operator: 'b' })).status, 201);
    const third = await anon.post('/v1/agents/register', { name: 'a', operator: 'b' });
    assert.equal(third.status, 429);
  } finally {
    config.signupsPerHourPerIp = prev;
    _resetRateLimits();
  }
});

test('영업시간 밖 포장·배달 주문은 거절하고 다음 영업 시각을 알려준다', async () => {
  const { agent } = await setupAgentWithMandate(ctx);
  const cafe = ctx.merchantId('데모 커피 빈스'); // 매일 08:00~21:00
  const late = `${nextOpenDate(1)}T23:00:00+09:00`;
  const r = await agent.post('/v1/orders/quote', { merchant_id: cafe, items: [{ item_id: ctx.itemId('아메리카노'), quantity: 1 }], fulfillment: 'pickup', pickup_at: late });
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'merchant_closed');
  assert.equal(r.body.error.details.next_open_at, `${nextOpenDate(2)}T08:00:00+09:00`);
  const ok = await agent.post('/v1/orders/quote', { merchant_id: cafe, items: [{ item_id: ctx.itemId('아메리카노'), quantity: 1 }], fulfillment: 'pickup', pickup_at: r.body.error.details.next_open_at });
  assert.equal(ok.status, 200);

  // 배달: 영업일이 전혀 없으면 next_open_at = null
  const hansik = ctx.merchantId('데모 한식당 온기');
  const closedAll = JSON.stringify({ hours: { mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null }, delivery: { fee: 3000, min_order: 15000 } });
  const prev = ctx.db.prepare('SELECT delivery_config FROM merchants WHERE id=?').get(hansik).delivery_config;
  ctx.db.prepare('UPDATE merchants SET delivery_config=? WHERE id=?').run(closedAll, hansik);
  try {
    const d = await agent.post('/v1/orders/quote', { merchant_id: hansik, items: [{ item_id: ctx.itemId('불고기 정식'), quantity: 2 }], fulfillment: 'delivery', address: '서울' });
    assert.equal(d.body.error.code, 'merchant_closed');
    assert.equal(d.body.error.details.next_open_at, null);
  } finally {
    ctx.db.prepare('UPDATE merchants SET delivery_config=? WHERE id=?').run(prev, hansik);
  }
});
