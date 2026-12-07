// 예약: 식당·미용실·병원 등 시간 슬롯 기반. 전화 대신 에이전트가 직접 확정.
import { tx } from './db.js';
import { ApiError, newId, nowIso, parseJson } from './util.js';
import { config } from './config.js';
import { audit } from './audit.js';
import { authorize } from './mandates.js';
import { assertSlotBookable, getMerchantRow, reservationConfig } from './catalog.js';
import { charge, refund } from './payments.js';
import { HOLD_MINUTES } from './holds.js';

export function publicReservation(r, merchantName) {
  return {
    reservation_id: r.id,
    merchant_id: r.merchant_id,
    ...(merchantName && { merchant_name: merchantName }),
    user_id: r.user_id,
    agent_id: r.agent_id,
    mandate_id: r.mandate_id,
    start_at: r.start_at,
    party_size: r.party_size,
    deposit: r.deposit,
    notes: r.notes,
    status: r.status,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

const getRow = (db, id) => db.prepare('SELECT * FROM reservations WHERE id = ?').get(id);
const userOf = (db, id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);

function finalize(db, r, user) {
  // 보증금 결제 + 확정 + 가맹점 수수료 기록
  const pay = charge(user, r.deposit, `예약 보증금 ${r.id}`);
  const fee = config.reservationFee;
  db.prepare(`UPDATE reservations SET status='confirmed', payment_ref=?, platform_fee=?, updated_at=? WHERE id=?`)
    .run(pay?.payment_ref ?? null, fee, nowIso(), r.id);
  db.prepare(`INSERT INTO ledger (merchant_id, agent_id, ref_type, ref_id, gross, fee, kind, created_at) VALUES (?,?,?,?,?,?,'fee',?)`)
    .run(r.merchant_id, r.agent_id, 'reservation', r.id, r.deposit, fee, nowIso());
  return pay;
}

export function createReservation(db, agent, input) {
  const { mandate_id, merchant_id, start_at, notes } = input;
  const party = Number(input.party_size);
  if (!merchant_id || !start_at || !Number.isInteger(party)) {
    throw new ApiError(400, 'missing_fields', 'merchant_id, start_at, party_size 는 필수입니다.');
  }
  const m = getMerchantRow(db, merchant_id);
  const cfg = reservationConfig(m);
  const deposit = (cfg.deposit_per_person ?? 0) * party;
  const { mandate, needsUserConfirmation } = authorize(db, agent, mandate_id, 'reserve', deposit);
  const user = userOf(db, mandate.user_id);

  return tx(db, () => {
    const iso = assertSlotBookable(db, m, cfg, start_at, party);
    const id = newId('rsv');
    const at = nowIso();
    db.prepare(
      `INSERT INTO reservations (id, merchant_id, user_id, agent_id, mandate_id, start_at, party_size, deposit, notes, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(id, m.id, user.id, agent.id, mandate.id, iso, party, deposit, notes ?? null, 'awaiting_user', at, at);
    let r = getRow(db, id);
    if (!needsUserConfirmation) finalize(db, r, user);
    r = getRow(db, id);
    audit(db, { actor_type: 'agent', actor_id: agent.id, on_behalf_of: user.id, mandate_id: mandate.id, action: 'reservation.create', target: id, detail: { merchant_id, start_at: iso, party, deposit, status: r.status } });
    return {
      ...publicReservation(r, m.name),
      ...(r.status === 'awaiting_user' && {
        next_step: `보증금 ${deposit}원이 위임장 확인 기준(${mandate.confirm_above}원)을 넘어 사용자 확인이 필요합니다. 사용자가 확인하면 확정됩니다. 자리는 ${HOLD_MINUTES}분 동안 잡아 두며, 그 안에 확인되지 않으면 자동 취소됩니다.`,
      }),
      cancellation_policy: parseJson(m.policies, {}).reservation ?? null,
    };
  });
}

export function getReservationForAgent(db, agent, id) {
  const r = getRow(db, id);
  if (!r || r.agent_id !== agent.id) throw new ApiError(404, 'reservation_not_found', '예약을 찾을 수 없습니다.');
  return publicReservation(r);
}

export function confirmReservationByUser(db, user, id) {
  const r = getRow(db, id);
  if (!r || r.user_id !== user.id) throw new ApiError(404, 'reservation_not_found', '예약을 찾을 수 없습니다.');
  if (r.status !== 'awaiting_user') throw new ApiError(409, 'not_awaiting_user', `확인 대기 상태가 아닙니다(${r.status}).`);
  return tx(db, () => {
    finalize(db, r, user);
    audit(db, { actor_type: 'user', actor_id: user.id, mandate_id: r.mandate_id, action: 'reservation.user_confirm', target: id });
    return publicReservation(getRow(db, id));
  });
}

/**
 * 취소. 무료 취소 기한(policies.reservation.free_cancel_hours) 이전이면 보증금 전액 환불,
 * 이후면 보증금은 가맹점 귀속(노쇼 방지).
 */
export function cancelReservation(db, actor, id, reason) {
  const r = getRow(db, id);
  const owns =
    r &&
    ((actor.type === 'agent' && r.agent_id === actor.id) ||
      (actor.type === 'user' && r.user_id === actor.id) ||
      (actor.type === 'merchant' && r.merchant_id === actor.id));
  if (!owns) throw new ApiError(404, 'reservation_not_found', '예약을 찾을 수 없습니다.');
  if (actor.type === 'agent') authorize(db, actor.agent, r.mandate_id, 'cancel', 0);
  if (!['awaiting_user', 'confirmed'].includes(r.status)) throw new ApiError(409, 'not_cancellable', `취소할 수 없는 상태입니다(${r.status}).`);

  const m = getMerchantRow(db, r.merchant_id);
  const freeHours = parseJson(m.policies, {}).reservation?.free_cancel_hours ?? 0;
  const free = actor.type === 'merchant' || Date.parse(r.start_at) - Date.now() >= freeHours * 3600_000;
  const refundAmount = r.status === 'confirmed' && free ? r.deposit : 0;

  return tx(db, () => {
    db.prepare(`UPDATE reservations SET status='cancelled', updated_at=? WHERE id=?`).run(nowIso(), id);
    if (r.status === 'confirmed' && free) {
      db.prepare(`INSERT INTO ledger (merchant_id, agent_id, ref_type, ref_id, gross, fee, kind, created_at) VALUES (?,?,?,?,?,?,'fee_reversal',?)`)
        .run(r.merchant_id, r.agent_id, 'reservation', r.id, -r.deposit, -r.platform_fee, nowIso());
    }
    const rf = refund(r.payment_ref, refundAmount);
    audit(db, { actor_type: actor.type, actor_id: actor.id, on_behalf_of: r.user_id, mandate_id: r.mandate_id, action: 'reservation.cancel', target: id, detail: { reason, refund: refundAmount, free } });
    return {
      ...publicReservation(getRow(db, id)),
      refund_amount: refundAmount,
      deposit_forfeited: r.status === 'confirmed' && !free ? r.deposit : 0,
      ...(rf && { refund_ref: rf.refund_ref }),
    };
  });
}

export function listReservationsForMerchant(db, merchantId, date) {
  const rows = date
    ? db.prepare(`SELECT * FROM reservations WHERE merchant_id=? AND substr(start_at,1,10)=? ORDER BY start_at`).all(merchantId, date)
    : db.prepare(`SELECT * FROM reservations WHERE merchant_id=? ORDER BY start_at DESC LIMIT 200`).all(merchantId);
  return rows.map((r) => publicReservation(r));
}
