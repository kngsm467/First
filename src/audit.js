import { nowIso } from './util.js';

export function audit(db, { actor_type, actor_id = null, on_behalf_of = null, mandate_id = null, action, target = null, detail = null }) {
  db.prepare(
    `INSERT INTO audit_log (at, actor_type, actor_id, on_behalf_of, mandate_id, action, target, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(nowIso(), actor_type, actor_id, on_behalf_of, mandate_id, action, target, detail ? JSON.stringify(detail) : null);
}
