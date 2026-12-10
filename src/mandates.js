// 위임장(Mandate): "누가, 어떤 에이전트에게, 무엇을, 얼마까지" 맡겼는지.
// 기존 플랫폼들이 AI 를 막는 핵심 이유(대리 권한·책임 소재 불명확)를 데이터로 해결하는 부분.
import { ApiError, newId, nowIso, parseJson } from './util.js';
import { config } from './config.js';
import { audit } from './audit.js';
import { emit } from './events.js';

export const SCOPES = ['reserve', 'order', 'cancel'];

export function publicMandate(m) {
  if (!m) return null;
  return {
    mandate_id: m.id,
    user_id: m.user_id,
    agent_id: m.agent_id,
    scopes: parseJson(m.scopes, []),
    max_amount_per_tx: m.max_amount_per_tx,
    daily_limit: m.daily_limit,
    confirm_above: m.confirm_above,
    status: effectiveStatus(m),
    purpose: m.purpose,
    expires_at: m.expires_at,
    created_at: m.created_at,
    decided_at: m.decided_at,
  };
}

const effectiveStatus = (m) => (m.status === 'active' && Date.parse(m.expires_at) < Date.now() ? 'expired' : m.status);

const intOr = (v, d) => (v == null ? d : Number.isInteger(v) && v >= 0 ? v : NaN);

/** 에이전트가 사용자에게 권한을 요청한다. 사용자가 승인해야 active 가 된다. */
export function requestMandate(db, agent, input) {
  const { user_email, scopes, purpose } = input;
  if (!user_email) throw new ApiError(400, 'missing_fields', 'user_email 은 필수입니다.');
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.some((s) => !SCOPES.includes(s))) {
    throw new ApiError(400, 'invalid_scopes', `scopes 는 ${SCOPES.join(', ')} 중에서 골라야 합니다.`);
  }
  const max = intOr(input.max_amount_per_tx, 100_000);
  const daily = intOr(input.daily_limit, max * 3);
  const confirmAbove = intOr(input.confirm_above, 50_000);
  const days = input.expires_in_days ?? config.mandateDefaultDays;
  if ([max, daily, confirmAbove].some(Number.isNaN) || !(days > 0 && days <= 365)) {
    throw new ApiError(400, 'invalid_limits', '금액 한도는 0 이상의 정수(원), expires_in_days 는 1~365 여야 합니다.');
  }
  const user = db.prepare('SELECT id FROM users WHERE email = ?').get(user_email);
  if (!user) {
    throw new ApiError(404, 'user_not_found', '해당 이메일의 사용자가 없습니다.', '사용자가 먼저 플랫폼에 가입해야 위임장을 승인할 수 있습니다.');
  }
  const id = newId('mdt');
  const expires = new Date(Date.now() + days * 86400_000).toISOString();
  db.prepare(
    `INSERT INTO mandates (id, user_id, agent_id, scopes, max_amount_per_tx, daily_limit, confirm_above, status, purpose, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?)`,
  ).run(id, user.id, agent.id, JSON.stringify(scopes), max, daily, confirmAbove, purpose ?? null, expires, nowIso());
  audit(db, { actor_type: 'agent', actor_id: agent.id, on_behalf_of: user.id, mandate_id: id, action: 'mandate.request', detail: { scopes, max, daily, confirmAbove } });
  return {
    ...publicMandate(getMandate(db, id)),
    approve_url: `${config.publicBaseUrl}/consent/${id}`,
    next_step: '사용자에게 approve_url 을 전달해 승인을 받으세요. 승인 전에는 예약/주문을 할 수 없습니다. GET /v1/mandates/{id} 로 상태를 확인하세요.',
  };
}

export const getMandate = (db, id) => db.prepare('SELECT * FROM mandates WHERE id = ?').get(id);

export function getMandateForAgent(db, agent, id) {
  const m = getMandate(db, id);
  if (!m || m.agent_id !== agent.id) throw new ApiError(404, 'mandate_not_found', '위임장을 찾을 수 없습니다.');
  return publicMandate(m);
}

/** 사용자가 승인/거절. 승인 시 한도를 낮추는 것만 허용(높이기 불가). */
export function decideMandate(db, user, id, decision, overrides = {}) {
  const m = getMandate(db, id);
  if (!m || m.user_id !== user.id) throw new ApiError(404, 'mandate_not_found', '위임장을 찾을 수 없습니다.');
  if (m.status !== 'requested') throw new ApiError(409, 'mandate_already_decided', `이미 처리된 위임장입니다(${m.status}).`);
  const at = nowIso();
  if (decision === 'deny') {
    db.prepare(`UPDATE mandates SET status='denied', decided_at=? WHERE id=?`).run(at, id);
  } else {
    const lower = (k) => (Number.isInteger(overrides[k]) && overrides[k] >= 0 ? Math.min(overrides[k], m[k]) : m[k]);
    db.prepare(`UPDATE mandates SET status='active', decided_at=?, max_amount_per_tx=?, daily_limit=?, confirm_above=? WHERE id=?`)
      .run(at, lower('max_amount_per_tx'), lower('daily_limit'), lower('confirm_above'), id);
  }
  audit(db, { actor_type: 'user', actor_id: user.id, mandate_id: id, action: `mandate.${decision}` });
  const out = publicMandate(getMandate(db, id));
  emit(db, m.agent_id, decision === 'deny' ? 'mandate.denied' : 'mandate.approved', out);
  return out;
}

export function revokeMandate(db, user, id) {
  const m = getMandate(db, id);
  if (!m || m.user_id !== user.id) throw new ApiError(404, 'mandate_not_found', '위임장을 찾을 수 없습니다.');
  if (!['requested', 'active'].includes(m.status)) throw new ApiError(409, 'mandate_not_revocable', `이미 ${m.status} 상태입니다.`);
  db.prepare(`UPDATE mandates SET status='revoked', decided_at=? WHERE id=?`).run(nowIso(), id);
  audit(db, { actor_type: 'user', actor_id: user.id, mandate_id: id, action: 'mandate.revoke' });
  const out = publicMandate(getMandate(db, id));
  emit(db, m.agent_id, 'mandate.revoked', out);
  return out;
}

export function listMandatesForUser(db, user) {
  return db
    .prepare('SELECT m.*, a.name agent_name, a.operator agent_operator FROM mandates m JOIN agents a ON a.id = m.agent_id WHERE m.user_id = ? ORDER BY m.created_at DESC')
    .all(user.id)
    .map((m) => ({ ...publicMandate(m), agent_name: m.agent_name, agent_operator: m.agent_operator }));
}

/** 최근 24시간 이 위임장으로 묶인 금액(확인 대기 포함 — 쪼개기 우회 방지) */
function usedLast24h(db, mandateId) {
  const since = new Date(Date.now() - 86400_000).toISOString();
  const o = db.prepare(
    `SELECT COALESCE(SUM(total),0) s FROM orders WHERE mandate_id=? AND created_at>=? AND status IN ('awaiting_user','paid','accepted','fulfilled')`,
  ).get(mandateId, since).s;
  const r = db.prepare(
    `SELECT COALESCE(SUM(deposit),0) s FROM reservations WHERE mandate_id=? AND created_at>=? AND status IN ('awaiting_user','confirmed')`,
  ).get(mandateId, since).s;
  return o + r;
}

/**
 * 에이전트 행위 직전 권한 검사.
 * @returns {{mandate: object, needsUserConfirmation: boolean}}
 */
export function authorize(db, agent, mandateId, scope, amount) {
  if (!mandateId) {
    throw new ApiError(403, 'mandate_required', '이 작업에는 사용자 위임장이 필요합니다.', 'request_mandate(POST /v1/mandates) 로 사용자 승인을 먼저 받으세요.');
  }
  const m = getMandate(db, mandateId);
  if (!m || m.agent_id !== agent.id) throw new ApiError(403, 'mandate_not_found', '이 에이전트의 위임장이 아닙니다.');
  const status = effectiveStatus(m);
  if (status !== 'active') {
    throw new ApiError(403, `mandate_${status}`, `위임장 상태가 ${status} 입니다.`, status === 'requested' ? '사용자가 approve_url 에서 승인해야 합니다.' : '새 위임장을 요청하세요.');
  }
  if (!parseJson(m.scopes, []).includes(scope)) {
    throw new ApiError(403, 'scope_not_granted', `위임장에 '${scope}' 권한이 없습니다.`, `scopes 에 '${scope}' 를 포함해 새 위임장을 요청하세요.`);
  }
  if (amount > m.max_amount_per_tx) {
    throw new ApiError(403, 'exceeds_tx_limit', `1회 한도 ${m.max_amount_per_tx}원을 초과합니다(요청 ${amount}원).`, '금액을 줄이거나 사용자에게 한도 상향 위임장을 요청하세요.');
  }
  const used = usedLast24h(db, m.id);
  if (used + amount > m.daily_limit) {
    throw new ApiError(403, 'exceeds_daily_limit', `24시간 한도 ${m.daily_limit}원을 초과합니다(사용 ${used}원 + 요청 ${amount}원).`);
  }
  return { mandate: m, needsUserConfirmation: amount > m.confirm_above };
}
