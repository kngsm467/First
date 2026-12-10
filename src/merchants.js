// 가맹점(사장님) 입점·카탈로그 관리·정산 요약
import { ApiError, newId, newSecret, nowIso, parseJson, sha256 } from './util.js';
import { audit } from './audit.js';
import { publicItem, publicMerchant } from './catalog.js';

const CAPABILITIES = ['reservation', 'pickup', 'delivery', 'shipping'];

function validateReservationConfig(c) {
  if (!c) return null;
  const ok =
    Number.isInteger(c.slot_minutes) && c.slot_minutes >= 5 &&
    Number.isInteger(c.duration_minutes) && c.duration_minutes >= c.slot_minutes &&
    Number.isInteger(c.capacity) && c.capacity >= 1 &&
    Number.isInteger(c.max_party) && c.max_party >= 1 &&
    c.hours && typeof c.hours === 'object';
  if (!ok) {
    throw new ApiError(400, 'invalid_reservation_config', 'reservation_config 는 slot_minutes, duration_minutes, capacity, max_party, hours 가 필요합니다.', "hours 예: {\"mon\":[\"11:30\",\"21:00\"], \"sun\": null}");
  }
  return { unit: 'seat', min_lead_minutes: 60, max_days_ahead: 30, deposit_per_person: 0, ...c };
}

export function registerMerchant(db, input) {
  const { name, category, description, address, phone } = input;
  const capabilities = input.capabilities ?? [];
  if (!name || !category) throw new ApiError(400, 'missing_fields', 'name 과 category 는 필수입니다.');
  if (!Array.isArray(capabilities) || capabilities.some((c) => !CAPABILITIES.includes(c))) {
    throw new ApiError(400, 'invalid_capabilities', `capabilities 는 ${CAPABILITIES.join(', ')} 중에서 고릅니다.`);
  }
  const rcfg = validateReservationConfig(input.reservation_config);
  if (capabilities.includes('reservation') && !rcfg) {
    throw new ApiError(400, 'reservation_config_required', '예약을 받으려면 reservation_config 가 필요합니다.');
  }
  const id = newId('mch');
  const token = newSecret('mt');
  db.prepare(
    `INSERT INTO merchants (id, name, category, description, address, phone, capabilities, policies, reservation_config, delivery_config, owner_token_hash, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id, name, category, description ?? null, address ?? null, phone ?? null,
    JSON.stringify(capabilities), JSON.stringify(input.policies ?? {}),
    rcfg ? JSON.stringify(rcfg) : null,
    input.delivery_config ? JSON.stringify(input.delivery_config) : null,
    sha256(token), nowIso(),
  );
  audit(db, { actor_type: 'merchant', actor_id: id, action: 'merchant.register', detail: { name, capabilities } });
  return { merchant_id: id, merchant_token: token };
}

const SETTABLE = ['name', 'description', 'address', 'phone', 'capabilities', 'policies', 'reservation_config', 'delivery_config', 'status'];

/** 영업시간·정책·배송비 변경, AI 주문 일시 중지(status: paused) 등 */
export function updateMerchantSettings(db, merchant, patch = {}) {
  const unknown = Object.keys(patch).filter((k) => !SETTABLE.includes(k));
  if (unknown.length) throw new ApiError(400, 'unknown_fields', `바꿀 수 없는 항목: ${unknown.join(', ')}`, `가능한 항목: ${SETTABLE.join(', ')}`);
  const cur = db.prepare('SELECT * FROM merchants WHERE id=?').get(merchant.id);
  const next = {
    name: patch.name ?? cur.name,
    description: patch.description ?? cur.description,
    address: patch.address ?? cur.address,
    phone: patch.phone ?? cur.phone,
    capabilities: patch.capabilities ?? parseJson(cur.capabilities, []),
    policies: patch.policies ?? parseJson(cur.policies, {}),
    reservation_config: 'reservation_config' in patch ? validateReservationConfig(patch.reservation_config) : parseJson(cur.reservation_config),
    delivery_config: patch.delivery_config ?? parseJson(cur.delivery_config),
    status: patch.status ?? cur.status,
  };
  if (!['active', 'paused'].includes(next.status)) throw new ApiError(400, 'invalid_status', 'status 는 active | paused 입니다.');
  if (!next.name) throw new ApiError(400, 'missing_fields', 'name 은 비울 수 없습니다.');
  if (!Array.isArray(next.capabilities) || next.capabilities.some((c) => !CAPABILITIES.includes(c))) {
    throw new ApiError(400, 'invalid_capabilities', `capabilities 는 ${CAPABILITIES.join(', ')} 중에서 고릅니다.`);
  }
  if (next.capabilities.includes('reservation') && !next.reservation_config) {
    throw new ApiError(400, 'reservation_config_required', '예약을 받으려면 reservation_config 가 필요합니다.');
  }
  db.prepare(
    `UPDATE merchants SET name=?, description=?, address=?, phone=?, capabilities=?, policies=?, reservation_config=?, delivery_config=?, status=? WHERE id=?`,
  ).run(next.name, next.description, next.address, next.phone, JSON.stringify(next.capabilities), JSON.stringify(next.policies),
    next.reservation_config ? JSON.stringify(next.reservation_config) : null, next.delivery_config ? JSON.stringify(next.delivery_config) : null, next.status, merchant.id);
  audit(db, { actor_type: 'merchant', actor_id: merchant.id, action: 'merchant.settings', detail: { fields: Object.keys(patch) } });
  return { ...publicMerchant(db.prepare('SELECT * FROM merchants WHERE id=?').get(merchant.id)), status: next.status };
}

export function upsertItems(db, merchant, items) {
  if (!Array.isArray(items) || items.length === 0) throw new ApiError(400, 'missing_fields', 'items 배열이 필요합니다.');
  const out = [];
  for (const it of items) {
    if (!['product', 'menu'].includes(it.type) || !it.name || !Number.isInteger(it.price) || it.price < 0) {
      throw new ApiError(400, 'invalid_item', '각 항목은 type(product|menu), name, price(원, 정수)가 필요합니다.');
    }
    if (it.stock != null && !(Number.isInteger(it.stock) && it.stock >= 0)) throw new ApiError(400, 'invalid_item', 'stock 은 0 이상 정수 또는 null 입니다.');
    let id = it.item_id;
    if (id) {
      const cur = db.prepare('SELECT merchant_id FROM items WHERE id=?').get(id);
      if (!cur || cur.merchant_id !== merchant.id) throw new ApiError(404, 'item_not_found', `항목을 찾을 수 없습니다: ${id}`);
      db.prepare('UPDATE items SET type=?, name=?, description=?, price=?, stock=?, attributes=?, active=?, updated_at=? WHERE id=?')
        .run(it.type, it.name, it.description ?? null, it.price, it.stock ?? null, JSON.stringify(it.attributes ?? {}), it.active === false ? 0 : 1, nowIso(), id);
    } else {
      id = newId('itm');
      db.prepare('INSERT INTO items (id, merchant_id, type, name, description, price, stock, attributes, active, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(id, merchant.id, it.type, it.name, it.description ?? null, it.price, it.stock ?? null, JSON.stringify(it.attributes ?? {}), it.active === false ? 0 : 1, nowIso());
    }
    out.push(publicItem(db.prepare('SELECT * FROM items WHERE id=?').get(id)));
  }
  audit(db, { actor_type: 'merchant', actor_id: merchant.id, action: 'items.upsert', detail: { count: out.length } });
  return out;
}

export function merchantOverview(db, merchant) {
  const ledger = db.prepare(
    `SELECT COALESCE(SUM(gross),0) gross, COALESCE(SUM(fee),0) fee, COUNT(*) FILTER (WHERE kind='fee') tx_count FROM ledger WHERE merchant_id=?`,
  ).get(merchant.id);
  const byAgent = db.prepare(
    `SELECT l.agent_id, a.name agent_name, a.operator, a.tier, COUNT(*) FILTER (WHERE l.kind='fee') tx_count, SUM(l.gross) gross
     FROM ledger l JOIN agents a ON a.id = l.agent_id WHERE l.merchant_id=? GROUP BY l.agent_id ORDER BY gross DESC`,
  ).all(merchant.id);
  // 에이전트 품질: 이 가게에서 마감된 예약 중 노쇼 비율
  const rsvStats = db.prepare(
    `SELECT agent_id, COUNT(*) FILTER (WHERE status IN ('completed','no_show')) closed, COUNT(*) FILTER (WHERE status='no_show') no_shows
     FROM reservations WHERE merchant_id=? GROUP BY agent_id`,
  ).all(merchant.id);
  for (const a of byAgent) {
    const st = rsvStats.find((x) => x.agent_id === a.agent_id);
    a.no_shows = st?.no_shows ?? 0;
    a.no_show_rate = st?.closed ? Math.round((st.no_shows / st.closed) * 1000) / 10 : null; // %
  }
  return {
    merchant: { ...publicMerchant(merchant), status: merchant.status },
    totals: { gross_sales: ledger.gross, platform_fees: ledger.fee, transactions: ledger.tx_count },
    by_agent: byAgent,
    items: db.prepare('SELECT * FROM items WHERE merchant_id=? ORDER BY type, name').all(merchant.id).map(publicItem),
  };
}

export function pendingForUser(db, user) {
  const orders = db.prepare(`SELECT o.*, m.name merchant_name FROM orders o JOIN merchants m ON m.id=o.merchant_id WHERE o.user_id=? AND o.status='awaiting_user'`).all(user.id);
  const reservations = db.prepare(`SELECT r.*, m.name merchant_name FROM reservations r JOIN merchants m ON m.id=r.merchant_id WHERE r.user_id=? AND r.status='awaiting_user'`).all(user.id);
  return {
    orders: orders.map((o) => ({ order_id: o.id, merchant_name: o.merchant_name, total: o.total, lines: parseJson(o.lines), agent_id: o.agent_id, created_at: o.created_at })),
    reservations: reservations.map((r) => ({ reservation_id: r.id, merchant_name: r.merchant_name, start_at: r.start_at, party_size: r.party_size, deposit: r.deposit, agent_id: r.agent_id })),
  };
}

export function activityForUser(db, user) {
  return db.prepare(
    `SELECT l.at, l.actor_type, l.actor_id, a.name actor_name, l.mandate_id, l.action, l.target, l.detail FROM audit_log l
     LEFT JOIN agents a ON l.actor_type='agent' AND a.id = l.actor_id
     WHERE l.on_behalf_of=? OR (l.actor_type='user' AND l.actor_id=?) ORDER BY l.id DESC LIMIT 100`,
  )
    .all(user.id, user.id)
    .map((r) => ({ ...r, detail: parseJson(r.detail) }));
}
