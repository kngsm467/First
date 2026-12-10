// 시나리오 데모: AI 비서가 MCP(2026-07-28)로 접속해 예약·포장 주문·쇼핑을 사용자 대신 처리한다.
// 실행: npm run demo   (메모리 DB로 서버를 띄우고 끝나면 종료)
import { randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { client, nextOpenDate, startServer } from '../test/helpers.js';

const won = (n) => `${Number(n).toLocaleString('ko-KR')}원`;
const width = (t) => [...t].reduce((w, ch) => w + (ch.codePointAt(0) > 0x1100 ? 2 : 1), 0);
const say = (who, msg) => console.log(`${who}${' '.repeat(Math.max(0, 7 - width(who)))}│ ${msg}`);
/** 오늘(KST) 기준 내일 이후의 첫 토요일 */
function nextSaturday() {
  for (let i = 1; i < 9; i++) {
    const d = new Date(Date.now() + 9 * 3600_000 + i * 86400_000);
    if (d.getUTCDay() === 6) return d.toISOString().slice(0, 10);
  }
}

const ctx = await startServer();
const anon = client(ctx.base);
const user = client(ctx.base, ctx.seeded.user.user_token);

say('사용자', '"토요일 저녁 7시 한식당 4명 예약하고, 커피 2잔 포장, 머그컵 2개도 주문해줘."');

// 1) 에이전트 등록 → MCP 연결
const reg = (await anon.post('/v1/agents/register', { name: '데모 AI 비서', operator: '데모 에이전트사', contact_url: 'https://agent.example' })).body;
const mcp = new Client({ name: 'demo-assistant', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
await mcp.connect(new StreamableHTTPClientTransport(new URL(`${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${reg.api_key}` } } }));
const tool = async (name, args) => {
  const r = await mcp.callTool({ name, arguments: args });
  const data = JSON.parse(r.content[0].text);
  if (r.isError) throw new Error(`${name}: ${data.error.code} — ${data.error.message}`);
  return data;
};
say('AI', `MCP 연결 (프로토콜 ${mcp.getNegotiatedProtocolVersion()}), 도구 ${(await mcp.listTools()).tools.length}개 확인`);

// 2) 위임장
const mandate = await tool('request_mandate', { user_email: 'demo@example.com', scopes: ['reserve', 'order', 'cancel'], max_amount_per_tx: 100000, confirm_above: 50000, purpose: '주말 식사 예약과 생활용품·커피 주문' });
say('AI', `권한 요청 → 승인 링크 전달: ${mandate.approve_url}`);
await user.post(`/v1/me/mandates/${mandate.mandate_id}/approve`, { daily_limit: 200000 });
say('사용자', '승인 (1회 10만원, 하루 20만원, 5만원 초과는 내가 직접 확인)');

// 3) 예약: 여러 가게 빈자리를 한 번에 찾고 고르기
const date = nextSaturday();
const found = await tool('search_available_slots', { date, time: '19:00', party_size: 4, category: 'restaurant', query: '한식' });
const pick = found.results[0];
const slot = pick.slots[0];
say('AI', `토요일 19시 전후 4명 가능한 한식당 ${found.results.length}곳 중 '${pick.name}' ${slot.time} 선택 (무료취소 ${pick.free_cancel_hours}시간 전까지)`);
const hansik = { name: pick.name, merchant_id: pick.merchant_id };
const rsv = await tool('create_reservation', { mandate_id: mandate.mandate_id, merchant_id: hansik.merchant_id, start_at: slot.start_at, party_size: 4, notes: '아이 의자 1개', idempotency_key: randomUUID() });
say('AI', `${hansik.name} ${slot.start_at.replace('T', ' ').slice(0, 16)} 4명 예약 → ${rsv.status} (전화 0통)`);

// 4) 포장 주문: 커피
const cafe = (await tool('search_merchants', { capability: 'pickup', category: 'cafe' })).merchants[0];
const americano = (await tool('search_items', { merchant_id: cafe.merchant_id, query: '아메리카노' })).items[0];
const coffeeReq = { merchant_id: cafe.merchant_id, items: [{ item_id: americano.item_id, quantity: 2 }], fulfillment: 'pickup' };
let cq = await mcp.callTool({ name: 'quote_order', arguments: coffeeReq });
if (cq.isError) {
  // 영업시간이 아니면 오류에 담긴 다음 영업 시각으로 예약 주문
  const err = JSON.parse(cq.content[0].text).error;
  say('AI', `지금은 ${cafe.name} 영업시간이 아님(${err.code}) → ${err.details.next_open_at.slice(5, 16).replace('T', ' ')} 픽업으로 예약 주문`);
  coffeeReq.pickup_at = err.details.next_open_at;
}
cq = await tool('quote_order', coffeeReq);
const coffee = await tool('create_order', { ...coffeeReq, mandate_id: mandate.mandate_id, expected_total: cq.total, idempotency_key: randomUUID() });
say('AI', `${cafe.name} 아메리카노 2잔 ${won(coffee.total)} → ${coffee.status}, 픽업 ${coffee.pickup_at.slice(5, 16).replace('T', ' ')}`);

// 5) 쇼핑: 최저가 비교 후 주문
const mugs = (await tool('search_items', { query: '머그', type: 'product', in_stock_only: true })).items;
const mug = mugs[0];
const shopReq = { merchant_id: mug.merchant_id, items: [{ item_id: mug.item_id, quantity: 2 }], fulfillment: 'shipping', address: '서울 중구 데모로 9' };
const sq = await tool('quote_order', shopReq);
say('AI', `머그 ${mugs.length}건 비교 → '${mug.name}' 2개: 상품 ${won(sq.subtotal)} + 배송 ${won(sq.delivery_fee)} = ${won(sq.total)}`);
const shop = await tool('create_order', { ...shopReq, mandate_id: mandate.mandate_id, expected_total: sq.total, idempotency_key: randomUUID() });
say('AI', `주문 → ${shop.status}`);

// 6) 고액: 오마카세 보증금 → 사용자 확인
const sushi = (await tool('search_merchants', { query: '스시' })).merchants[0];
const sDate = nextOpenDate(3, ['sun']);
const sAv = await tool('check_availability', { merchant_id: sushi.merchant_id, date: sDate, party_size: 2 });
const sSlot = sAv.slots.find((s) => s.bookable);
const sRsv = await tool('create_reservation', { mandate_id: mandate.mandate_id, merchant_id: sushi.merchant_id, start_at: sSlot.start_at, party_size: 2, idempotency_key: randomUUID() });
say('AI', `${sushi.name} 2명 보증금 ${won(sRsv.deposit)} → ${sRsv.status} (5만원 초과라 사용자 확인 필요)`);
await user.post(`/v1/me/reservations/${sRsv.reservation_id}/confirm`);
say('사용자', `확인 → ${(await tool('get_reservation', { reservation_id: sRsv.reservation_id })).status}`);

// 7) 가게가 주문을 접수하면 AI는 알림 피드로 바로 안다(같은 주문을 반복 조회할 필요 없음)
const cafeOwner = client(ctx.base, ctx.seeded.merchants.find((x) => x.name === cafe.name).merchant_token);
await cafeOwner.post(`/v1/merchant/orders/${coffee.order_id}/accept`);
const feed = await tool('list_events', { after: 0 });
say('AI', `알림 ${feed.events.length}건 수신: ${[...new Set(feed.events.map((e) => e.type))].join(', ')}`);
say('AI', `→ "커피 주문을 가게에서 접수했어요"라고 사용자에게 알림`);

// 8) 사장님 화면
console.log('');
for (const name of [hansik.name, cafe.name, sushi.name]) {
  const m = ctx.seeded.merchants.find((x) => x.name === name);
  const ov = (await client(ctx.base, m.merchant_token).get('/v1/merchant/overview')).body;
  say('사장님', `${name}: AI 경유 거래 ${ov.totals.transactions}건 · 결제액 ${won(ov.totals.gross_sales)} · 플랫폼 수수료 ${won(ov.totals.platform_fees)}`);
}

await mcp.close();
await ctx.close();
