// 검색·조회·빈자리 계산 (부작용 없음 — 에이전트가 마음껏 비교할 수 있는 영역)
import { ApiError, assertDate, fromMinutes, kstIso, parseJson, toKst, toMinutes, weekdayOf } from './util.js';

export function publicMerchant(m) {
  if (!m) return null;
  return {
    merchant_id: m.id,
    name: m.name,
    category: m.category,
    accepting: m.status === 'active', // false = 가게가 AI 주문·예약을 일시 중지함
    description: m.description,
    address: m.address,
    capabilities: parseJson(m.capabilities, []),
    policies: parseJson(m.policies, {}),
    reservation: m.reservation_config ? publicReservationConfig(parseJson(m.reservation_config)) : null,
    fulfillment: parseJson(m.delivery_config, null),
  };
}

const publicReservationConfig = (c) => ({
  hours_kst: c.hours,
  slot_minutes: c.slot_minutes,
  duration_minutes: c.duration_minutes,
  max_party: c.max_party,
  min_lead_minutes: c.min_lead_minutes,
  max_days_ahead: c.max_days_ahead,
  deposit_per_person: c.deposit_per_person ?? 0,
});

export function publicItem(i) {
  return {
    item_id: i.id,
    merchant_id: i.merchant_id,
    type: i.type,
    name: i.name,
    description: i.description,
    price: i.price,
    currency: 'KRW',
    in_stock: i.stock == null ? true : i.stock > 0,
    stock: i.stock,
    attributes: parseJson(i.attributes, {}),
    active: i.active === 1,
    updated_at: i.updated_at,
  };
}

export function getMerchantRow(db, id) {
  const m = db.prepare(`SELECT * FROM merchants WHERE id = ? AND status IN ('active','paused')`).get(id);
  if (!m) throw new ApiError(404, 'merchant_not_found', `가맹점을 찾을 수 없습니다: ${id}`, 'search_merchants 로 merchant_id 를 확인하세요.');
  return m;
}

/** 새 예약·주문을 받는 중인지(취소·조회는 일시 중지 중에도 가능) */
export function assertAccepting(m) {
  if (m.status !== 'active') {
    throw new ApiError(409, 'merchant_paused', `${m.name} 이(가) 지금 AI 주문·예약을 잠시 받지 않습니다.`, '다른 가맹점을 찾거나 나중에 다시 시도하세요.');
  }
}

const like = (q) => `%${String(q).replace(/[%_]/g, '')}%`;
const clampLimit = (n, d = 20) => Math.min(Math.max(Number(n) || d, 1), 100);

export function searchMerchants(db, { q, category, capability, limit } = {}) {
  const where = [`status = 'active'`];
  const args = [];
  if (q) {
    where.push('(name LIKE ? OR description LIKE ? OR address LIKE ?)');
    args.push(like(q), like(q), like(q));
  }
  if (category) {
    where.push('category = ?');
    args.push(category);
  }
  if (capability) {
    where.push(`EXISTS (SELECT 1 FROM json_each(capabilities) WHERE value = ?)`);
    args.push(capability);
  }
  const rows = db.prepare(`SELECT * FROM merchants WHERE ${where.join(' AND ')} ORDER BY name LIMIT ?`).all(...args, clampLimit(limit));
  return rows.map(publicMerchant);
}

export function searchItems(db, { q, merchant_id, type, max_price, in_stock_only, limit } = {}) {
  const where = ['i.active = 1', `m.status = 'active'`];
  const args = [];
  if (q) {
    where.push('(i.name LIKE ? OR i.description LIKE ?)');
    args.push(like(q), like(q));
  }
  if (merchant_id) {
    where.push('i.merchant_id = ?');
    args.push(merchant_id);
  }
  if (type) {
    where.push('i.type = ?');
    args.push(type);
  }
  if (max_price != null) {
    where.push('i.price <= ?');
    args.push(Number(max_price));
  }
  if (in_stock_only) where.push('(i.stock IS NULL OR i.stock > 0)');
  const rows = db
    .prepare(`SELECT i.* FROM items i JOIN merchants m ON m.id = i.merchant_id WHERE ${where.join(' AND ')} ORDER BY i.price ASC LIMIT ?`)
    .all(...args, clampLimit(limit, 30));
  return rows.map(publicItem);
}

// ─────────────────────────── 예약 가능 시간 계산 ───────────────────────────
export function reservationConfig(m) {
  const caps = parseJson(m.capabilities, []);
  const cfg = parseJson(m.reservation_config);
  if (!caps.includes('reservation') || !cfg) {
    throw new ApiError(400, 'reservation_not_supported', '이 가맹점은 예약을 받지 않습니다.', "search_merchants 에서 capability='reservation' 으로 찾으세요.");
  }
  return cfg;
}

const unitsOf = (cfg, party) => (cfg.unit === 'booking' ? 1 : party);

/** date(KST)의 슬롯별 점유량 맵 (분 → 사용 단위 수) */
function occupancy(db, m, cfg, date) {
  const rows = db
    .prepare(`SELECT start_at, party_size FROM reservations WHERE merchant_id = ? AND status IN ('awaiting_user','confirmed') AND substr(start_at,1,10) = ?`)
    .all(m.id, date);
  const used = new Map();
  for (const r of rows) {
    const start = toMinutes(toKst(r.start_at).time);
    for (let t = start; t < start + cfg.duration_minutes; t += cfg.slot_minutes) {
      used.set(t, (used.get(t) ?? 0) + unitsOf(cfg, r.party_size));
    }
  }
  return used;
}

function slotRemaining(cfg, used, start) {
  let remaining = cfg.capacity;
  for (let t = start; t < start + cfg.duration_minutes; t += cfg.slot_minutes) {
    remaining = Math.min(remaining, cfg.capacity - (used.get(t) ?? 0));
  }
  return remaining;
}

function checkBookingWindow(cfg, date, time) {
  const startEpoch = Date.parse(kstIso(date, time));
  if (startEpoch < Date.now() + (cfg.min_lead_minutes ?? 0) * 60_000) return 'too_soon';
  if (startEpoch > Date.now() + (cfg.max_days_ahead ?? 60) * 86400_000) return 'too_far';
  return null;
}

export function availability(db, merchantId, date, partySize = 2) {
  assertDate(date);
  const m = getMerchantRow(db, merchantId);
  const cfg = reservationConfig(m);
  const party = Number(partySize);
  if (!Number.isInteger(party) || party < 1) throw new ApiError(400, 'invalid_party_size', 'party_size 는 1 이상의 정수입니다.');
  const hours = cfg.hours[weekdayOf(date)];
  const base = { merchant_id: m.id, merchant_name: m.name, date, party_size: party, timezone: 'Asia/Seoul', deposit_total: (cfg.deposit_per_person ?? 0) * party };
  if (m.status !== 'active') return { ...base, open: false, slots: [], note: '가게가 AI 예약을 일시 중지했습니다.' };
  if (!hours) return { ...base, open: false, slots: [], note: '휴무일입니다.' };
  if (party > cfg.max_party) return { ...base, open: true, slots: [], note: `최대 ${cfg.max_party}명까지 예약 가능합니다.` };

  const used = occupancy(db, m, cfg, date);
  const slots = [];
  const [open, close] = hours.map(toMinutes);
  for (let s = open; s + cfg.duration_minutes <= close; s += cfg.slot_minutes) {
    const time = fromMinutes(s);
    const remaining = slotRemaining(cfg, used, s);
    const window = checkBookingWindow(cfg, date, time);
    slots.push({ start_at: kstIso(date, time), time, remaining, bookable: !window && remaining >= unitsOf(cfg, party) });
  }
  return { ...base, open: true, slots };
}

/** 예약 생성 직전 재검증(트랜잭션 안에서 호출) */
export function assertSlotBookable(db, m, cfg, startAt, party) {
  const { date, time, iso } = toKst(startAt);
  const hours = cfg.hours[weekdayOf(date)];
  if (!hours) throw new ApiError(409, 'closed', `${date} 은 휴무일입니다.`, 'check_availability 로 가능한 날짜를 확인하세요.');
  if (party < 1 || party > cfg.max_party) throw new ApiError(400, 'invalid_party_size', `인원은 1~${cfg.max_party}명입니다.`);
  const [open, close] = hours.map(toMinutes);
  const s = toMinutes(time);
  if (s < open || s + cfg.duration_minutes > close || (s - open) % cfg.slot_minutes !== 0) {
    throw new ApiError(409, 'invalid_slot', `${time} 은 예약 가능한 시작 시각이 아닙니다.`, 'check_availability 결과의 start_at 값을 그대로 쓰세요.');
  }
  const window = checkBookingWindow(cfg, date, time);
  if (window === 'too_soon') throw new ApiError(409, 'too_soon', `최소 ${cfg.min_lead_minutes}분 전까지 예약해야 합니다.`);
  if (window === 'too_far') throw new ApiError(409, 'too_far', `${cfg.max_days_ahead}일 이후는 예약할 수 없습니다.`);
  const remaining = slotRemaining(cfg, occupancy(db, m, cfg, date), s);
  if (remaining < unitsOf(cfg, party)) {
    throw new ApiError(409, 'slot_full', `${iso} 은 자리가 부족합니다(남은 수용량 ${Math.max(remaining, 0)}).`, 'check_availability 로 다른 시간을 고르세요.');
  }
  return iso;
}

/**
 * 여러 가게의 빈자리를 한 번에 찾는다. 예: "토요일 19시 전후 4명, 한식"
 * time 을 주면 ±window_minutes 안의 슬롯만, 가까운 순으로 돌려준다.
 */
export function searchAvailableSlots(db, { date, time, party_size = 2, window_minutes = 60, category, query, limit = 10 }) {
  assertDate(date);
  if (time != null && !/^\d{2}:\d{2}$/.test(time)) throw new ApiError(400, 'invalid_time', 'time 은 HH:MM(KST) 형식입니다.');
  const merchants = searchMerchants(db, { q: query, category, capability: 'reservation', limit: 100 });
  const target = time ? toMinutes(time) : null;
  const win = Math.min(Math.max(Number(window_minutes) || 60, 0), 720);
  const results = [];
  for (const pm of merchants) {
    const av = availability(db, pm.merchant_id, date, party_size);
    let slots = av.slots.filter((s) => s.bookable);
    if (target != null) {
      slots = slots
        .map((s) => ({ ...s, diff: Math.abs(toMinutes(s.time) - target) }))
        .filter((s) => s.diff <= win)
        .sort((a, b) => a.diff - b.diff)
        .map(({ diff, ...s }) => s);
    }
    if (slots.length) {
      results.push({
        merchant_id: pm.merchant_id, name: pm.name, category: pm.category, address: pm.address,
        deposit_total: av.deposit_total, free_cancel_hours: pm.policies?.reservation?.free_cancel_hours ?? null,
        slots: slots.slice(0, 6),
      });
    }
  }
  if (target != null) results.sort((a, b) => Math.abs(toMinutes(a.slots[0].time) - target) - Math.abs(toMinutes(b.slots[0].time) - target));
  return { date, time: time ?? null, party_size: Number(party_size), timezone: 'Asia/Seoul', results: results.slice(0, Math.min(Number(limit) || 10, 50)) };
}
