// 에이전트 알림: 주문·예약·위임장 상태가 바뀌면 이벤트를 남기고(아웃박스),
// 웹훅을 등록한 에이전트에게는 HMAC 서명과 함께 POST 로 보낸다. 웹훅이 없는 에이전트(대부분의 MCP 클라이언트)는
// list_events / GET /v1/events 로 가져간다. → 에이전트가 상태를 계속 폴링하지 않아도 된다.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { ApiError, newId, newSecret, nowIso, parseJson } from './util.js';
import { config } from './config.js';

export const EVENT_TYPES = [
  'mandate.approved', 'mandate.denied', 'mandate.revoked',
  'order.paid', 'order.accepted', 'order.fulfilled', 'order.cancelled', 'order.expired',
  'reservation.confirmed', 'reservation.cancelled', 'reservation.expired', 'reservation.completed', 'reservation.no_show',
];

/** 트랜잭션 안에서 호출 — 상태 변경과 이벤트 기록이 함께 커밋/롤백된다. */
export function emit(db, agentId, type, data) {
  const agent = db.prepare('SELECT webhook_url FROM agents WHERE id=?').get(agentId);
  db.prepare(`INSERT INTO events (id, agent_id, type, data, created_at, delivery, next_attempt_at) VALUES (?,?,?,?,?,?,?)`)
    .run(newId('evt'), agentId, type, JSON.stringify(data), nowIso(), agent?.webhook_url ? 'pending' : 'none', Date.now());
}

const publicEvent = (e) => ({ event_id: e.id, seq: e.seq, type: e.type, created_at: e.created_at, data: parseJson(e.data) });

/** 폴링 피드: after(seq) 이후 이벤트를 오래된 순으로 */
export function listEvents(db, agent, { after = 0, limit = 50 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = db.prepare('SELECT * FROM events WHERE agent_id=? AND seq>? ORDER BY seq LIMIT ?').all(agent.id, Number(after) || 0, n);
  const events = rows.map(publicEvent);
  return { events, next_after: events.length ? events.at(-1).seq : Number(after) || 0, has_more: events.length === n };
}

// ─────────────────────────── 웹훅 등록 ───────────────────────────
const PRIVATE_V4 = [/^10\./, /^127\./, /^169\.254\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

/** 내부망 주소로 요청을 보내게 만드는 공격(SSRF)을 막기 위한 1차 검사 */
export function assertSafeWebhookUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new ApiError(400, 'invalid_webhook_url', 'URL 형식이 아닙니다.');
  }
  if (config.allowInsecureWebhooks) return u.toString();
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const bad =
    u.protocol !== 'https:' ||
    host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local') ||
    (isIP(host) === 4 && PRIVATE_V4.some((r) => r.test(host))) ||
    (isIP(host) === 6 && (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')));
  if (bad) throw new ApiError(400, 'invalid_webhook_url', '웹훅은 공인 주소의 https URL 만 등록할 수 있습니다.');
  return u.toString();
}

export function setWebhook(db, agent, url) {
  if (url == null || url === '') {
    db.prepare('UPDATE agents SET webhook_url=NULL, webhook_secret=NULL WHERE id=?').run(agent.id);
    return { webhook_url: null };
  }
  const safe = assertSafeWebhookUrl(url);
  const secret = newSecret('whsec');
  db.prepare('UPDATE agents SET webhook_url=?, webhook_secret=? WHERE id=?').run(safe, secret, agent.id);
  return {
    webhook_url: safe,
    webhook_secret: secret,
    verify: 'X-Webhook-Signature: t=<unix초>,v1=<hex HMAC-SHA256(secret, "<t>.<본문>")> — 5분 이상 지난 t 는 버리세요.',
    events: EVENT_TYPES,
  };
}

export function signWebhook(secret, body, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

/** 에이전트 쪽에서 쓰는 검증 도우미 */
export function verifyWebhook(secret, body, header, toleranceSec = 300) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!m || Math.abs(Date.now() / 1000 - Number(m[1])) > toleranceSec) return false;
  const expected = Buffer.from(signWebhook(secret, body, Number(m[1])).split('v1=')[1], 'hex');
  return timingSafeEqual(expected, Buffer.from(m[2], 'hex'));
}

// ─────────────────────────── 전송(재시도 포함) ───────────────────────────
const BACKOFF_SEC = [10, 60, 300, 1800, 7200, 21600]; // 최대 7회 시도

export async function deliverPending(db, { fetchImpl = fetch, now = Date.now() } = {}) {
  const due = db.prepare(
    `SELECT e.*, a.webhook_url, a.webhook_secret FROM events e JOIN agents a ON a.id=e.agent_id
     WHERE e.delivery='pending' AND e.next_attempt_at <= ? ORDER BY e.seq LIMIT 50`,
  ).all(now);
  for (const e of due) {
    if (!e.webhook_url) {
      db.prepare(`UPDATE events SET delivery='none' WHERE seq=?`).run(e.seq);
      continue;
    }
    const body = JSON.stringify(publicEvent(e));
    let error = null;
    try {
      const res = await fetchImpl(e.webhook_url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-webhook-id': e.id, 'x-webhook-signature': signWebhook(e.webhook_secret, body) },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      if (res.status < 200 || res.status >= 300) error = `HTTP ${res.status}`;
    } catch (err) {
      error = err.name === 'TimeoutError' ? 'timeout' : String(err.message ?? err);
    }
    const attempts = e.attempts + 1;
    if (!error) {
      db.prepare(`UPDATE events SET delivery='delivered', attempts=?, last_error=NULL WHERE seq=?`).run(attempts, e.seq);
    } else if (attempts > BACKOFF_SEC.length) {
      db.prepare(`UPDATE events SET delivery='failed', attempts=?, last_error=? WHERE seq=?`).run(attempts, error, e.seq);
    } else {
      db.prepare(`UPDATE events SET attempts=?, last_error=?, next_attempt_at=? WHERE seq=?`).run(attempts, error, now + BACKOFF_SEC[attempts - 1] * 1000, e.seq);
    }
  }
  return due.length;
}

export function startWebhookDispatcher(db, intervalMs = 2000) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await deliverPending(db);
    } catch (err) {
      console.error('webhook dispatcher', err);
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
