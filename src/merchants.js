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
    `SELECT l.agent_id, a.name agent_name, a.operator, COUNT(*) FILTER (WHERE l.kind='fee') tx_count, SUM(l.gross) gross
     FROM ledger l JOIN agents a ON a.id = l.agent_id WHERE l.merchant_id=? GROUP BY l.agent_id ORDER BY gross DESC`,
  ).all(merchant.id);
  return {
    merchant: publicMerchant(merchant),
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
  return db.prepare(`SELECT at, actor_type, actor_id, mandate_id, action, target, detail FROM audit_log WHERE on_behalf_of=? OR (actor_type='user' AND actor_id=?) ORDER BY id DESC LIMIT 100`)
    .all(user.id, user.id)
    .map((r) => ({ ...r, detail: parseJson(r.detail) }));
}
