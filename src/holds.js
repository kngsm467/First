// 사용자 확인 대기(awaiting_user)로 잡아 둔 자리·재고가 무한정 묶이지 않도록 만료 처리
import { nowIso, parseJson } from './util.js';
import { audit } from './audit.js';
import { tx } from './db.js';
import { emit } from './events.js';

export const HOLD_MINUTES = Number(process.env.HOLD_MINUTES ?? 30);

export function expireStaleHolds(db) {
  const cutoff = new Date(Date.now() - HOLD_MINUTES * 60_000).toISOString();
  const orders = db.prepare(`SELECT * FROM orders WHERE status='awaiting_user' AND created_at < ?`).all(cutoff);
  const rsvs = db.prepare(`SELECT id, user_id, agent_id, mandate_id FROM reservations WHERE status='awaiting_user' AND created_at < ?`).all(cutoff);
  if (orders.length === 0 && rsvs.length === 0) return 0;
  tx(db, () => {
    for (const o of orders) {
      for (const l of parseJson(o.lines, [])) db.prepare('UPDATE items SET stock = stock + ? WHERE id = ? AND stock IS NOT NULL').run(l.quantity, l.item_id);
      db.prepare(`UPDATE orders SET status='expired', updated_at=? WHERE id=?`).run(nowIso(), o.id);
      audit(db, { actor_type: 'system', on_behalf_of: o.user_id, mandate_id: o.mandate_id, action: 'order.hold_expired', target: o.id });
      emit(db, o.agent_id, 'order.expired', { order_id: o.id, merchant_id: o.merchant_id, total: o.total, status: 'expired', reason: `사용자가 ${HOLD_MINUTES}분 안에 확인하지 않음` });
    }
    for (const r of rsvs) {
      db.prepare(`UPDATE reservations SET status='expired', updated_at=? WHERE id=?`).run(nowIso(), r.id);
      audit(db, { actor_type: 'system', on_behalf_of: r.user_id, mandate_id: r.mandate_id, action: 'reservation.hold_expired', target: r.id });
      emit(db, r.agent_id, 'reservation.expired', { reservation_id: r.id, status: 'expired', reason: `사용자가 ${HOLD_MINUTES}분 안에 확인하지 않음` });
    }
  });
  return orders.length + rsvs.length;
}
