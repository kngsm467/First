// MCP 서버 (2026-07-28 스펙, 공식 TypeScript SDK v2). 요청마다 인증된 에이전트에 묶인 서버 인스턴스를 만든다.
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { ApiError } from './util.js';
import { runAgentOp } from './ops.js';

const won = z.number().int().nonnegative();
const idemKey = z.string().min(8).max(200).describe('요청마다 고유한 값(UUID 권장). 네트워크 오류로 재시도할 때는 같은 값을 그대로 쓰면 중복 처리되지 않습니다.');
const kstDateTime = z.string().describe('ISO8601 시각. 예: 2026-12-24T19:00:00+09:00 (check_availability 의 start_at 값을 그대로 쓰세요)');

const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const CANCEL = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const TOOLS = [
  ['search_merchants', '가맹점 검색', '예약·주문·쇼핑이 가능한 가맹점을 찾습니다. capability 로 reservation(예약)·pickup(포장)·delivery(배달)·shipping(택배) 지원 여부를 거를 수 있습니다.', READ,
    z.object({
      query: z.string().optional().describe('이름·설명·주소 키워드'),
      category: z.string().optional().describe('restaurant | cafe | beauty | retail 등'),
      capability: z.enum(['reservation', 'pickup', 'delivery', 'shipping']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })],
  ['get_merchant', '가맹점 상세', '영업시간, 예약 규칙, 배송비, 취소·환불·노쇼 정책(수치)을 포함한 가맹점 상세 정보를 돌려줍니다.', READ,
    z.object({ merchant_id: z.string() })],
  ['search_items', '상품·메뉴 검색', '상품(product)과 메뉴(menu)를 가격 오름차순으로 검색합니다. 가격은 원(KRW), 부가세 포함 판매가입니다.', READ,
    z.object({
      query: z.string().optional(),
      merchant_id: z.string().optional(),
      type: z.enum(['product', 'menu']).optional(),
      max_price: won.optional(),
      in_stock_only: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })],
  ['check_availability', '예약 가능 시간 조회', '특정 날짜(KST)의 예약 가능한 시작 시각과 남은 수용량, 필요한 보증금을 돌려줍니다.', READ,
    z.object({ merchant_id: z.string(), date: z.string().describe('YYYY-MM-DD (KST)'), party_size: z.number().int().min(1).default(2) })],
  ['search_available_slots', '여러 가게 빈자리 한 번에 찾기', '날짜·인원(·희망 시각)으로 예약 가능한 가게와 시간을 한 번에 찾습니다. time 을 주면 그 시각에 가까운 순으로 정렬합니다. "토요일 7시쯤 4명 한식" 같은 요청에 쓰세요.', READ,
    z.object({
      date: z.string().describe('YYYY-MM-DD (KST)'),
      time: z.string().regex(/^\d{2}:\d{2}$/).optional().describe('희망 시각 HH:MM (KST)'),
      window_minutes: z.number().int().min(0).max(720).default(60).describe('희망 시각 앞뒤 허용 범위(분)'),
      party_size: z.number().int().min(1).default(2),
      category: z.string().optional(),
      query: z.string().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })],
  ['list_events', '상태 변경 알림 가져오기', '내 에이전트의 주문·예약·위임장 상태 변경(사용자 승인, 가게 접수·완료, 자동 만료, 노쇼 등)을 오래된 순으로 가져옵니다. 응답의 next_after 를 다음 호출의 after 로 넘기세요. 웹훅을 등록했다면 같은 내용이 POST 로도 옵니다.', READ,
    z.object({ after: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(200).optional() })],
  ['request_mandate', '사용자 위임장 요청', '사용자 대신 예약·주문·취소하려면 먼저 위임장이 필요합니다. 반환된 approve_url 을 사용자에게 전달해 승인을 받으세요. 한도는 원 단위입니다.', { ...WRITE, idempotentHint: false },
    z.object({
      user_email: z.string().email(),
      scopes: z.array(z.enum(['reserve', 'order', 'cancel'])).min(1),
      max_amount_per_tx: won.optional().describe('1회 결제 한도(기본 100,000원)'),
      daily_limit: won.optional().describe('24시간 누적 한도(기본 1회 한도×3)'),
      confirm_above: won.optional().describe('이 금액을 넘으면 사용자 최종 확인 필요(기본 50,000원)'),
      purpose: z.string().optional().describe('사용자에게 보여줄 요청 사유'),
      expires_in_days: z.number().int().min(1).max(365).optional(),
    })],
  ['get_mandate', '위임장 상태 조회', '위임장 상태(requested/active/denied/revoked/expired)와 한도를 확인합니다.', READ,
    z.object({ mandate_id: z.string() })],
  ['create_reservation', '예약 생성', '위임장 범위 안에서 예약을 확정합니다. 보증금이 confirm_above 를 넘으면 status=awaiting_user 로 자리를 잡아 두고 사용자 확인을 기다립니다.', WRITE,
    z.object({ mandate_id: z.string(), merchant_id: z.string(), start_at: kstDateTime, party_size: z.number().int().min(1), notes: z.string().max(500).optional(), idempotency_key: idemKey })],
  ['get_reservation', '예약 조회', '예약 상태를 조회합니다.', READ, z.object({ reservation_id: z.string() })],
  ['cancel_reservation', '예약 취소', "예약을 취소합니다(위임장에 'cancel' 권한 필요). 무료 취소 기한 이전이면 보증금 전액 환불, 이후면 보증금은 가맹점에 귀속됩니다.", CANCEL,
    z.object({ reservation_id: z.string(), reason: z.string().optional() })],
  ['quote_order', '주문 견적', '부작용 없이 주문 금액(상품가·배송비·합계)과 재고·최소주문금액을 검증합니다. create_order 전에 호출해 사용자에게 금액을 보여 주세요.', READ,
    z.object({
      merchant_id: z.string(),
      items: z.array(z.object({ item_id: z.string(), quantity: z.number().int().min(1).max(99) })).min(1),
      fulfillment: z.enum(['shipping', 'pickup', 'delivery']),
      address: z.string().optional().describe('shipping/delivery 시 필수'),
      pickup_at: kstDateTime.optional(),
    })],
  ['create_order', '주문·결제', '위임장 범위 안에서 주문하고 결제합니다. expected_total 에 견적 합계를 넣으면 그 사이 가격이 바뀐 경우 결제하지 않고 price_changed 오류를 돌려줍니다.', WRITE,
    z.object({
      mandate_id: z.string(),
      merchant_id: z.string(),
      items: z.array(z.object({ item_id: z.string(), quantity: z.number().int().min(1).max(99) })).min(1),
      fulfillment: z.enum(['shipping', 'pickup', 'delivery']),
      address: z.string().optional(),
      pickup_at: kstDateTime.optional(),
      expected_total: won.describe('quote_order 의 total'),
      notes: z.string().max(500).optional(),
      idempotency_key: idemKey,
    })],
  ['get_order', '주문 조회', '주문 상태(awaiting_user/paid/accepted/fulfilled/cancelled)를 조회합니다.', READ, z.object({ order_id: z.string() })],
  ['cancel_order', '주문 취소', "가맹점 접수 전(paid/awaiting_user) 주문을 취소하고 전액 환불합니다(위임장에 'cancel' 권한 필요).", CANCEL,
    z.object({ order_id: z.string(), reason: z.string().optional() })],
];

const result = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data });
const errorResult = (err) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify(err.toJSON(), null, 2) }] });

export const INSTRUCTIONS = `AI 에이전트 전용 예약·쇼핑·주문 플랫폼입니다.
권장 흐름: (1) search_merchants / search_items / check_availability 로 탐색 → (2) request_mandate 로 사용자 위임장을 받고 approve_url 을 사용자에게 전달 → get_mandate 로 active 확인 → (3) 예약은 create_reservation, 주문은 quote_order 후 create_order(expected_total 포함).
모든 금액은 원(KRW) 정수, 시각은 KST(+09:00)입니다. 변경 작업에는 idempotency_key 를 넣고, 재시도 시 같은 값을 쓰세요. 오류는 {error:{code,message,hint}} 형식이며 hint 대로 조치하면 됩니다.
status=awaiting_user 는 사용자 최종 확인 대기 상태입니다. 사용자가 확인하기 전에 다시 주문하지 마세요.
사용자 승인·가게 접수·자동 만료 같은 변화는 list_events 로 확인하세요(같은 상태를 반복 조회할 필요 없음).`;

/** 인증된 에이전트 1명에 대한 MCP 서버 인스턴스 */
export function buildMcpServer(db, agent) {
  const server = new McpServer({ name: 'agent-native-commerce', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  for (const [name, title, description, annotations, inputSchema] of TOOLS) {
    server.registerTool(name, { title, description, inputSchema, annotations }, async (args) => {
      try {
        const out = runAgentOp(db, agent, name, args);
        if (out.status >= 400) return { isError: true, content: [{ type: 'text', text: JSON.stringify(out.body) }] };
        return result(out.replayed ? { ...out.body, idempotent_replay: true } : out.body);
      } catch (err) {
        if (err instanceof ApiError) return errorResult(err);
        throw err;
      }
    });
  }
  return server;
}

export const TOOL_NAMES = TOOLS.map((t) => t[0]);
