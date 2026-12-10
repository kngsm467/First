// 공식 MCP 클라이언트 SDK(v2, 2026-07-28)로 실제 에이전트처럼 접속해 검증
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { cafePickupAt, client, nextOpenDate, startServer } from './helpers.js';
import { TOOL_NAMES } from '../src/mcp.js';

// 신규(2026-07-28, 무상태)와 구형(2025, initialize 핸드셰이크) 클라이언트 모두 지원하는지 확인
const ERAS = [
  ['MCP 2026-07-28 (신규)', { pin: '2026-07-28' }, '2026-07-28'],
  ['MCP 2025 (구형 호환)', 'legacy', '2025-11-25'],
];

for (const [label, mode, expectedVersion] of ERAS) describe(label, () => {
  let ctx, mcp, apiKey;
  before(async () => {
    ctx = await startServer();
    apiKey = (await client(ctx.base).post('/v1/agents/register', { name: 'MCP 비서', operator: '테스트사' })).body.api_key;
    mcp = new Client({ name: 'test-agent', version: '1.0.0' }, { versionNegotiation: { mode } });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${apiKey}` } } }));
  });
  after(async () => {
    await mcp?.close();
    await ctx.close();
  });

  const call = async (name, args) => {
    const r = await mcp.callTool({ name, arguments: args });
    return { ...r, data: JSON.parse(r.content[0].text) };
  };

  test('협상된 프로토콜 버전', () => {
    assert.equal(mcp.getNegotiatedProtocolVersion(), expectedVersion);
  });

  test('도구 목록과 안내문이 노출된다', async () => {
    const { tools } = await mcp.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [...TOOL_NAMES].sort());
    const search = tools.find((t) => t.name === 'search_merchants');
    assert.equal(search.annotations.readOnlyHint, true);
    assert.ok(search.inputSchema.properties.capability);
  });

  test('MCP 만으로 탐색 → 위임장 → 예약 → 주문까지 완료', async () => {
    const found = await call('search_merchants', { capability: 'pickup' });
    const cafe = found.data.merchants.find((m) => m.name === '데모 커피 빈스');
    assert.ok(cafe);

    const mandate = await call('request_mandate', { user_email: 'demo@example.com', scopes: ['reserve', 'order'], purpose: '아침 커피와 저녁 예약' });
    assert.equal(mandate.data.status, 'requested');
    // 사용자가 승인 화면에서 승인
    await client(ctx.base, ctx.seeded.user.user_token).post(`/v1/me/mandates/${mandate.data.mandate_id}/approve`, {});
    assert.equal((await call('get_mandate', { mandate_id: mandate.data.mandate_id })).data.status, 'active');

    const menu = await call('search_items', { merchant_id: cafe.merchant_id, query: '아메리카노' });
    const americano = menu.data.items[0];
    const quote = await call('quote_order', { merchant_id: cafe.merchant_id, items: [{ item_id: americano.item_id, quantity: 2 }], fulfillment: 'pickup', pickup_at: cafePickupAt() });
    assert.equal(quote.data.total, 9000);

    const key = randomUUID();
    const args = { mandate_id: mandate.data.mandate_id, merchant_id: cafe.merchant_id, items: [{ item_id: americano.item_id, quantity: 2 }], fulfillment: 'pickup', pickup_at: quote.data.pickup_at, expected_total: quote.data.total, idempotency_key: key };
    const order = await call('create_order', args);
    assert.equal(order.data.status, 'paid');
    const replay = await call('create_order', args);
    assert.equal(replay.data.order_id, order.data.order_id);
    assert.equal(replay.data.idempotent_replay, true);

    const hansik = (await call('search_merchants', { query: '온기' })).data.merchants[0];
    const date = nextOpenDate(2, ['mon']);
    const av = await call('check_availability', { merchant_id: hansik.merchant_id, date, party_size: 3 });
    const slot = av.data.slots.find((s) => s.bookable);
    const rsv = await call('create_reservation', { mandate_id: mandate.data.mandate_id, merchant_id: hansik.merchant_id, start_at: slot.start_at, party_size: 3, idempotency_key: randomUUID() });
    assert.equal(rsv.data.status, 'confirmed');
  });

  test('오류는 isError + code/hint 로 돌려준다', async () => {
    const r = await call('get_merchant', { merchant_id: 'mch_nope' });
    assert.equal(r.isError, true);
    assert.equal(r.data.error.code, 'merchant_not_found');
    assert.ok(r.data.error.hint);
  });

  test('API 키 없이 MCP 접속하면 401', async () => {
    const res = await fetch(`${ctx.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 401);
  });
});
