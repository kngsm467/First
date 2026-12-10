// 에이전트 작업 계층: REST 와 MCP 가 같은 함수를 호출한다(동작·검증·감사 로그가 항상 동일).
import { ApiError } from './util.js';
import { availability, getMerchantRow, publicMerchant, searchAvailableSlots, searchItems, searchMerchants } from './catalog.js';
import { listEvents } from './events.js';
import { getMandateForAgent, requestMandate } from './mandates.js';
import { cancelReservation, createReservation, getReservationForAgent } from './reservations.js';
import { cancelOrder, createOrder, getOrderForAgent, publicQuote, quote } from './orders.js';
import { withIdempotency } from './idempotency.js';

const omitKey = ({ idempotency_key, ...rest }) => rest;

export const agentOps = {
  search_merchants: (db, agent, a) => ({ merchants: searchMerchants(db, { q: a.query, category: a.category, capability: a.capability, limit: a.limit }) }),
  get_merchant: (db, agent, a) => publicMerchant(getMerchantRow(db, a.merchant_id)),
  search_items: (db, agent, a) => ({ items: searchItems(db, { q: a.query, merchant_id: a.merchant_id, type: a.type, max_price: a.max_price, in_stock_only: a.in_stock_only, limit: a.limit }) }),
  check_availability: (db, agent, a) => availability(db, a.merchant_id, a.date, a.party_size ?? 2),
  search_available_slots: (db, agent, a) => searchAvailableSlots(db, a),
  list_events: (db, agent, a) => listEvents(db, agent, a),

  request_mandate: (db, agent, a) => requestMandate(db, agent, a),
  get_mandate: (db, agent, a) => getMandateForAgent(db, agent, a.mandate_id),

  quote_order: (db, agent, a) => publicQuote(quote(db, a)),

  // 변경 작업은 모두 멱등성 키 필수
  create_order: (db, agent, a, key) =>
    withIdempotency(db, agent.id, key ?? a.idempotency_key, { op: 'create_order', ...omitKey(a) }, () => ({ status: 201, body: createOrder(db, agent, a) })),
  create_reservation: (db, agent, a, key) =>
    withIdempotency(db, agent.id, key ?? a.idempotency_key, { op: 'create_reservation', ...omitKey(a) }, () => ({ status: 201, body: createReservation(db, agent, a) })),

  get_order: (db, agent, a) => getOrderForAgent(db, agent, a.order_id),
  get_reservation: (db, agent, a) => getReservationForAgent(db, agent, a.reservation_id),
  cancel_order: (db, agent, a) => cancelOrder(db, { type: 'agent', id: agent.id, agent }, a.order_id, a.reason),
  cancel_reservation: (db, agent, a) => cancelReservation(db, { type: 'agent', id: agent.id, agent }, a.reservation_id, a.reason),
};

/** 멱등 작업 결과({status, body, replayed})와 일반 결과를 같은 모양으로 맞춘다. */
export function runAgentOp(db, agent, name, args, idempotencyKey) {
  const fn = agentOps[name];
  if (!fn) throw new ApiError(404, 'unknown_operation', name);
  const out = fn(db, agent, args ?? {}, idempotencyKey);
  if (out && typeof out === 'object' && 'replayed' in out && 'status' in out) return out;
  return { status: 200, body: out, replayed: false };
}
