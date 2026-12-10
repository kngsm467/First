// 에이전트·개발자용 OpenAPI 3.1 문서 (핵심 경로 위주)
const ref = (n) => ({ $ref: `#/components/schemas/${n}` });
const json = (schema) => ({ content: { 'application/json': { schema } } });
const idem = { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 8 }, description: '재시도 시 같은 값 사용 → 중복 처리 없음' };
const p = (name, where = 'path', required = true, schema = { type: 'string' }) => ({ name, in: where, required, schema });
const ok = (schema, code = '200') => ({ [code]: { description: 'OK', ...json(schema) }, default: { description: '오류', ...json(ref('Error')) } });

export function buildOpenApi(base) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Agent-Native Commerce API',
      version: '0.1.0',
      description: 'AI 에이전트가 사용자 위임장 범위 안에서 예약·쇼핑·주문을 처리하는 API. 금액은 원(KRW) 정수, 시각은 KST(+09:00). 같은 기능을 MCP(/mcp)로도 제공합니다.',
    },
    servers: [{ url: base }],
    security: [{ agentKey: [] }],
    components: {
      securitySchemes: {
        agentKey: { type: 'http', scheme: 'bearer', description: '에이전트 API 키. 공개키를 등록한 에이전트는 RFC 9421 서명(ed25519) 필수.' },
      },
      schemas: {
        Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, hint: { type: 'string' }, details: { type: 'object' } } } } },
        OrderInput: {
          type: 'object',
          required: ['merchant_id', 'items', 'fulfillment'],
          properties: {
            mandate_id: { type: 'string' },
            merchant_id: { type: 'string' },
            items: { type: 'array', items: { type: 'object', required: ['item_id', 'quantity'], properties: { item_id: { type: 'string' }, quantity: { type: 'integer', minimum: 1 } } } },
            fulfillment: { enum: ['shipping', 'pickup', 'delivery'] },
            address: { type: 'string' },
            pickup_at: { type: 'string', format: 'date-time' },
            expected_total: { type: 'integer', description: 'quote 의 total. 다르면 409 price_changed' },
            notes: { type: 'string' },
          },
        },
        ReservationInput: {
          type: 'object',
          required: ['mandate_id', 'merchant_id', 'start_at', 'party_size'],
          properties: { mandate_id: { type: 'string' }, merchant_id: { type: 'string' }, start_at: { type: 'string', format: 'date-time' }, party_size: { type: 'integer' }, notes: { type: 'string' } },
        },
        MandateRequest: {
          type: 'object',
          required: ['user_email', 'scopes'],
          properties: {
            user_email: { type: 'string', format: 'email' },
            scopes: { type: 'array', items: { enum: ['reserve', 'order', 'cancel'] } },
            max_amount_per_tx: { type: 'integer' },
            daily_limit: { type: 'integer' },
            confirm_above: { type: 'integer' },
            purpose: { type: 'string' },
            expires_in_days: { type: 'integer' },
          },
        },
        Object: { type: 'object' },
      },
    },
    paths: {
      '/v1/agents/register': {
        post: {
          security: [],
          summary: '에이전트 등록(API 키 발급)',
          requestBody: json({ type: 'object', required: ['name', 'operator'], properties: { name: { type: 'string' }, operator: { type: 'string' }, contact_url: { type: 'string' }, public_key: { type: 'string', description: 'Ed25519 공개키 PEM(선택)' } } }),
          responses: ok(ref('Object'), '201'),
        },
      },
      '/v1/availability': {
        get: {
          summary: '여러 가게 빈자리 한 번에 찾기',
          parameters: [p('date', 'query'), p('time', 'query', false), p('party_size', 'query', false, { type: 'integer' }), p('window_minutes', 'query', false, { type: 'integer' }), p('category', 'query', false), p('q', 'query', false)],
          responses: ok(ref('Object')),
        },
      },
      '/v1/events': { get: { summary: '상태 변경 알림 피드', parameters: [p('after', 'query', false, { type: 'integer' }), p('limit', 'query', false, { type: 'integer' })], responses: ok(ref('Object')) } },
      '/v1/agents/me/webhook': {
        put: { summary: '웹훅 등록/해제(url: null)', requestBody: json({ type: 'object', properties: { url: { type: ['string', 'null'] } } }), responses: ok(ref('Object')) },
      },
      '/v1/merchants': { get: { summary: '가맹점 검색', parameters: [p('q', 'query', false), p('category', 'query', false), p('capability', 'query', false)], responses: ok(ref('Object')) } },
      '/v1/merchants/{id}': { get: { summary: '가맹점 상세(정책 포함)', parameters: [p('id')], responses: ok(ref('Object')) } },
      '/v1/merchants/{id}/availability': { get: { summary: '예약 가능 시간', parameters: [p('id'), p('date', 'query'), p('party_size', 'query', false, { type: 'integer' })], responses: ok(ref('Object')) } },
      '/v1/items': { get: { summary: '상품·메뉴 검색', parameters: [p('q', 'query', false), p('merchant_id', 'query', false), p('type', 'query', false), p('max_price', 'query', false, { type: 'integer' }), p('in_stock_only', 'query', false, { type: 'boolean' })], responses: ok(ref('Object')) } },
      '/v1/mandates': { post: { summary: '사용자 위임장 요청', requestBody: json(ref('MandateRequest')), responses: ok(ref('Object')) } },
      '/v1/mandates/{id}': { get: { summary: '위임장 상태', parameters: [p('id')], responses: ok(ref('Object')) } },
      '/v1/reservations': { post: { summary: '예약 생성', parameters: [idem], requestBody: json(ref('ReservationInput')), responses: ok(ref('Object'), '201') } },
      '/v1/reservations/{id}': { get: { summary: '예약 조회', parameters: [p('id')], responses: ok(ref('Object')) } },
      '/v1/reservations/{id}/cancel': { post: { summary: '예약 취소', parameters: [p('id')], responses: ok(ref('Object')) } },
      '/v1/orders/quote': { post: { summary: '주문 견적(부작용 없음)', requestBody: json(ref('OrderInput')), responses: ok(ref('Object')) } },
      '/v1/orders': { post: { summary: '주문·결제', parameters: [idem], requestBody: json(ref('OrderInput')), responses: ok(ref('Object'), '201') } },
      '/v1/orders/{id}': { get: { summary: '주문 조회', parameters: [p('id')], responses: ok(ref('Object')) } },
      '/v1/orders/{id}/cancel': { post: { summary: '주문 취소', parameters: [p('id')], responses: ok(ref('Object')) } },
    },
  };
}
