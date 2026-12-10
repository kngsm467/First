// 주문: 쇼핑(배송)과 음식·상품 주문(픽업/배달)을 하나의 흐름으로.
// 견적(quote) → 주문(create, expected_total 로 가격 변동 감지) → (필요 시 사용자 확인) → 결제 → 가맹점 접수/완료
import { tx } from './db.js';
import { ApiError, isOpenAt, newId, nextOpenAt, nowIso, parseJson, toKst } from './util.js';
import { config } from './config.js';
import { audit } from './audit.js';
import { authorize } from './mandates.js';
import { assertAccepting, getMerchantRow } from './catalog.js';
import { emit } from './events.js';
import { charge, refund } from './payments.js';
import { HOLD_MINUTES } from './holds.js';

export const FULFILLMENTS = ['shipping', 'pickup', 'delivery'];

export function publicOrder(o, merchantName) {
  return {
    order_id: o.id,
    merchant_id: o.merchant_id,
    ...(merchantName && { merchant_name: merchantName }),
    user_id: o.user_id,
    agent_id: o.agent_id,
    mandate_id: o.mandate_id,
    fulfillment: o.fulfillment,
    lines: parseJson(o.lines, []),
    subtotal: o.subtotal,
    delivery_fee: o.delivery_fee,
    total: o.total,
    currency: 'KRW',
    address: o.address,
    pickup_at: o.pickup_at,
    notes: o.notes,
    status: o.status,
    created_at: o.created_at,
    updated_at: o.updated_at,
  };
}

const getRow = (db, id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);

/** 부작용 없는 가격 계산. 에이전트는 주문 전에 반드시 이 결과를 사용자에게 보여줄 수 있다. */
export function quote(db, { merchant_id, items, fulfillment, address, pickup_at }) {
  if (!merchant_id || !Array.isArray(items) || items.length === 0) {
    throw new ApiError(400, 'missing_fields', 'merchant_id 와 items[{item_id, quantity}] 는 필수입니다.');
  }
  if (!FULFILLMENTS.includes(fulfillment)) {
    throw new ApiError(400, 'invalid_fulfillment', `fulfillment 는 ${FULFILLMENTS.join(' | ')} 중 하나입니다.`);
  }
  const m = getMerchantRow(db, merchant_id);
  assertAccepting(m);
  const caps = parseJson(m.capabilities, []);
  if (!caps.includes(fulfillment)) {
    throw new ApiError(400, 'fulfillment_not_supported', `이 가맹점은 '${fulfillment}' 를 지원하지 않습니다(지원: ${caps.join(', ')}).`);
  }
  const dcfg = parseJson(m.delivery_config, {})[fulfillment] ?? {};
  if ((fulfillment === 'shipping' || fulfillment === 'delivery') && !address) {
    throw new ApiError(400, 'address_required', '배송/배달에는 address 가 필요합니다.');
  }
  let pickupIso = null;
  const hours = parseJson(m.delivery_config, {}).hours; // 포장·배달 주문 받는 시간(택배는 해당 없음)
  if (fulfillment === 'pickup') {
    const lead = dcfg.lead_minutes ?? 0;
    pickupIso = pickup_at ? toKst(pickup_at).iso : toKst(new Date(Date.now() + lead * 60_000).toISOString()).iso;
    if (Date.parse(pickupIso) < Date.now() + lead * 60_000 - 60_000) {
      throw new ApiError(409, 'pickup_too_soon', `픽업은 최소 ${lead}분 뒤부터 가능합니다.`);
    }
    if (hours && !isOpenAt(hours, Date.parse(pickupIso))) {
      const next = nextOpenAt(hours, Math.max(Date.parse(pickupIso), Date.now() + lead * 60_000));
      throw new ApiError(409, 'merchant_closed', `${pickupIso.slice(11, 16)} 은 영업시간이 아닙니다.`,
        next ? `사용자가 원하면 pickup_at 에 영업시간 안의 시각(가장 빠른 시각 ${next})을 넣어 예약 주문하세요.` : '당분간 영업 일정이 없습니다.',
        { next_open_at: next, hours_kst: hours });
    }
  }
  if (fulfillment === 'delivery' && hours && !isOpenAt(hours, Date.now())) {
    const next = nextOpenAt(hours, Date.now());
    throw new ApiError(409, 'merchant_closed', '지금은 배달 주문을 받지 않는 시간입니다.', next ? `${next} 이후에 다시 주문하세요.` : undefined, { next_open_at: next, hours_kst: hours });
  }

  const merged = new Map();
  for (const it of items) {
    const q = Number(it.quantity ?? 1);
    if (!it.item_id || !Number.isInteger(q) || q < 1 || q > 99) {
      throw new ApiError(400, 'invalid_item', '각 항목은 item_id 와 1~99 사이 정수 quantity 가 필요합니다.');
    }
    merged.set(it.item_id, (merged.get(it.item_id) ?? 0) + q);
  }
  const lines = [];
  for (const [itemId, qty] of merged) {
    const row = db.prepare('SELECT * FROM items WHERE id = ? AND merchant_id = ?').get(itemId, m.id);
    if (!row || !row.active) throw new ApiError(404, 'item_not_found', `판매 중인 항목이 아닙니다: ${itemId}`, '같은 가맹점의 item_id 만 한 주문에 담을 수 있습니다.');
    if (row.stock != null && row.stock < qty) {
      throw new ApiError(409, 'out_of_stock', `'${row.name}' 재고가 부족합니다(남은 ${row.stock}개, 요청 ${qty}개).`);
    }
    lines.push({ item_id: row.id, name: row.name, type: row.type, unit_price: row.price, quantity: qty, line_total: row.price * qty });
  }
  const subtotal = lines.reduce((s, l) => s + l.line_total, 0);
  if (dcfg.min_order && subtotal < dcfg.min_order) {
    throw new ApiError(409, 'below_min_order', `최소 주문금액 ${dcfg.min_order}원 미만입니다(현재 ${subtotal}원).`);
  }
  const deliveryFee = fulfillment === 'pickup' ? 0 : dcfg.free_over && subtotal >= dcfg.free_over ? 0 : (dcfg.fee ?? 0);
  return {
    merchant_id: m.id,
    merchant_name: m.name,
    fulfillment,
    address: fulfillment === 'pickup' ? null : address,
    pickup_at: pickupIso,
    lines,
    subtotal,
    delivery_fee: deliveryFee,
    total: subtotal + deliveryFee,
    currency: 'KRW',
    cancellation_policy: parseJson(m.policies, {}).order ?? null,
    _merchant: m,
  };
}

const strip = ({ _merchant, ...rest }) => rest;
export const publicQuote = (q) => strip(q);

function finalize(db, o, user) {
  const pay = charge(user, o.total, `주문 ${o.id}`);
  const fee = Math.round(o.subtotal * config.orderFeeRate);
  db.prepare(`UPDATE orders SET status='paid', payment_ref=?, platform_fee=?, updated_at=? WHERE id=?`).run(pay?.payment_ref ?? null, fee, nowIso(), o.id);
  db.prepare(`INSERT INTO ledger (merchant_id, agent_id, ref_type, ref_id, gross, fee, kind, created_at) VALUES (?,?,?,?,?,?,'fee',?)`)
    .run(o.merchant_id, o.agent_id, 'order', o.id, o.subtotal, fee, nowIso());
  emit(db, o.agent_id, 'order.paid', publicOrder(getRow(db, o.id)));
}

export function createOrder(db, agent, input) {
  const q = quote(db, input);
  if (input.expected_total != null && Number(input.expected_total) !== q.total) {
    throw new ApiError(409, 'price_changed', `예상 금액(${input.expected_total}원)과 현재 금액(${q.total}원)이 다릅니다.`, '다시 quote_order 를 호출해 사용자에게 바뀐 금액을 알리고 동의를 받으세요.');
  }
  const { mandate, needsUserConfirmation } = authorize(db, agent, input.mandate_id, 'order', q.total);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(mandate.user_id);

  return tx(db, () => {
    // 재고 차감(조건부 UPDATE 로 경합 방지)
    for (const l of q.lines) {
      const res = db.prepare('UPDATE items SET stock = stock - ? WHERE id = ? AND stock IS NOT NULL AND stock >= ?').run(l.quantity, l.item_id, l.quantity);
      const row = db.prepare('SELECT stock FROM items WHERE id = ?').get(l.item_id);
      if (row.stock != null && res.changes === 0) throw new ApiError(409, 'out_of_stock', `'${l.name}' 재고가 부족합니다.`);
    }
    const id = newId('ord');
    const at = nowIso();
    db.prepare(
      `INSERT INTO orders (id, merchant_id, user_id, agent_id, mandate_id, fulfillment, lines, subtotal, delivery_fee, total, address, pickup_at, notes, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(id, q.merchant_id, user.id, agent.id, mandate.id, q.fulfillment, JSON.stringify(q.lines), q.subtotal, q.delivery_fee, q.total, q.address, q.pickup_at, input.notes ?? null, 'awaiting_user', at, at);
    if (!needsUserConfirmation) finalize(db, getRow(db, id), user);
    const o = getRow(db, id);
    audit(db, { actor_type: 'agent', actor_id: agent.id, on_behalf_of: user.id, mandate_id: mandate.id, action: 'order.create', target: id, detail: { total: q.total, status: o.status } });
    return {
      ...publicOrder(o, q.merchant_name),
      ...(o.status === 'awaiting_user' && {
        next_step: `금액 ${q.total}원이 위임장 확인 기준(${mandate.confirm_above}원)을 넘어 사용자 확인이 필요합니다. 재고는 ${HOLD_MINUTES}분 동안 확보해 두며, 그 안에 확인되지 않으면 자동 취소됩니다.`,
      }),
      cancellation_policy: q.cancellation_policy,
    };
  });
}

export function getOrderForAgent(db, agent, id) {
  const o = getRow(db, id);
  if (!o || o.agent_id !== agent.id) throw new ApiError(404, 'order_not_found', '주문을 찾을 수 없습니다.');
  return publicOrder(o);
}

export function confirmOrderByUser(db, user, id) {
  const o = getRow(db, id);
  if (!o || o.user_id !== user.id) throw new ApiError(404, 'order_not_found', '주문을 찾을 수 없습니다.');
  if (o.status !== 'awaiting_user') throw new ApiError(409, 'not_awaiting_user', `확인 대기 상태가 아닙니다(${o.status}).`);
  return tx(db, () => {
    finalize(db, o, user);
    audit(db, { actor_type: 'user', actor_id: user.id, mandate_id: o.mandate_id, action: 'order.user_confirm', target: id });
    return publicOrder(getRow(db, id));
  });
}

/** 취소: 가맹점 접수(accepted) 전까지 가능. 재고 복원 + 전액 환불 + 수수료 취소. */
export function cancelOrder(db, actor, id, reason) {
  const o = getRow(db, id);
  const owns =
    o &&
    ((actor.type === 'agent' && o.agent_id === actor.id) ||
      (actor.type === 'user' && o.user_id === actor.id) ||
      (actor.type === 'merchant' && o.merchant_id === actor.id));
  if (!owns) throw new ApiError(404, 'order_not_found', '주문을 찾을 수 없습니다.');
  if (actor.type === 'agent') authorize(db, actor.agent, o.mandate_id, 'cancel', 0);
  if (!['awaiting_user', 'paid'].includes(o.status)) {
    throw new ApiError(409, 'not_cancellable', `취소할 수 없는 상태입니다(${o.status}).`, actor.type === 'merchant' ? undefined : '가맹점이 이미 접수한 주문은 가맹점과 협의가 필요합니다.');
  }
  return tx(db, () => {
    for (const l of parseJson(o.lines, [])) {
      db.prepare('UPDATE items SET stock = stock + ? WHERE id = ? AND stock IS NOT NULL').run(l.quantity, l.item_id);
    }
    db.prepare(`UPDATE orders SET status='cancelled', updated_at=? WHERE id=?`).run(nowIso(), id);
    let rf = null;
    if (o.status === 'paid') {
      rf = refund(o.payment_ref, o.total);
      db.prepare(`INSERT INTO ledger (merchant_id, agent_id, ref_type, ref_id, gross, fee, kind, created_at) VALUES (?,?,?,?,?,?,'fee_reversal',?)`)
        .run(o.merchant_id, o.agent_id, 'order', o.id, -o.subtotal, -o.platform_fee, nowIso());
    }
    audit(db, { actor_type: actor.type, actor_id: actor.id, on_behalf_of: o.user_id, mandate_id: o.mandate_id, action: 'order.cancel', target: id, detail: { reason } });
    emit(db, o.agent_id, 'order.cancelled', { ...publicOrder(getRow(db, id)), cancelled_by: actor.type, refund_amount: o.status === 'paid' ? o.total : 0 });
    return { ...publicOrder(getRow(db, id)), refund_amount: o.status === 'paid' ? o.total : 0, ...(rf && { refund_ref: rf.refund_ref }) };
  });
}

const MERCHANT_TRANSITIONS = { accept: ['paid', 'accepted'], fulfill: ['accepted', 'fulfilled'] };

export function merchantUpdateOrder(db, merchant, id, action) {
  const o = getRow(db, id);
  if (!o || o.merchant_id !== merchant.id) throw new ApiError(404, 'order_not_found', '주문을 찾을 수 없습니다.');
  if (action === 'cancel') return cancelOrder(db, { type: 'merchant', id: merchant.id }, id, 'merchant_cancel');
  const t = MERCHANT_TRANSITIONS[action];
  if (!t) throw new ApiError(400, 'invalid_action', 'action 은 accept | fulfill | cancel 입니다.');
  if (o.status !== t[0]) throw new ApiError(409, 'invalid_transition', `${o.status} 상태에서는 ${action} 할 수 없습니다.`);
  return tx(db, () => {
    db.prepare('UPDATE orders SET status=?, updated_at=? WHERE id=?').run(t[1], nowIso(), id);
    audit(db, { actor_type: 'merchant', actor_id: merchant.id, action: `order.${action}`, target: id });
    const out = publicOrder(getRow(db, id));
    emit(db, o.agent_id, `order.${t[1]}`, out);
    return out;
  });
}

export function listOrdersForMerchant(db, merchantId) {
  return db.prepare('SELECT * FROM orders WHERE merchant_id=? ORDER BY created_at DESC LIMIT 200').all(merchantId).map((o) => publicOrder(o));
}
