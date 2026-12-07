// 멱등성: 에이전트는 네트워크 오류 시 같은 요청을 재시도한다. 같은 키 → 같은 결과(중복 결제/예약 없음).
import { ApiError, nowIso, stableHash } from './util.js';

/**
 * @param {() => {status:number, body:any}} fn
 * @returns {{status:number, body:any, replayed:boolean}}
 */
export function withIdempotency(db, agentId, key, payload, fn) {
  if (!key || typeof key !== 'string' || key.length < 8 || key.length > 200) {
    throw new ApiError(400, 'idempotency_key_required', '변경 요청에는 8~200자의 멱등성 키가 필요합니다.', 'Idempotency-Key 헤더(MCP 는 idempotency_key 인자)에 요청마다 고유한 UUID 를 넣고, 재시도할 때는 같은 값을 쓰세요.');
  }
  const hash = stableHash(payload);
  const prev = db.prepare('SELECT * FROM idempotency WHERE agent_id=? AND key=?').get(agentId, key);
  if (prev) {
    if (prev.request_hash !== hash) {
      throw new ApiError(409, 'idempotency_key_reused', '같은 멱등성 키로 다른 내용의 요청이 왔습니다.', '새 요청에는 새 키를 쓰세요.');
    }
    return { status: prev.status_code, body: JSON.parse(prev.response), replayed: true };
  }
  // 실패한 요청은 트랜잭션이 롤백되어 부작용이 없으므로 저장하지 않는다.
  // → 사용자가 위임장을 승인하는 등 원인을 해소한 뒤 같은 키로 재시도하면 정상 처리된다.
  const result = fn();
  db.prepare('INSERT INTO idempotency (agent_id, key, request_hash, response, status_code, created_at) VALUES (?,?,?,?,?,?)')
    .run(agentId, key, hash, JSON.stringify(result.body), result.status, nowIso());
  return { ...result, replayed: false };
}
