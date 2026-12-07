import { randomBytes, createHash } from 'node:crypto';

export const nowIso = () => new Date().toISOString();

export function newId(prefix) {
  return `${prefix}_${randomBytes(9).toString('base64url')}`;
}

export function newSecret(prefix) {
  return `${prefix}_${randomBytes(24).toString('base64url')}`;
}

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** 에이전트가 그대로 분기 처리할 수 있도록 코드·HTTP 상태·해결 힌트를 담은 오류 */
export class ApiError extends Error {
  constructor(status, code, message, hint) {
    super(message);
    this.status = status;
    this.code = code;
    this.hint = hint;
  }
  toJSON() {
    return { error: { code: this.code, message: this.message, ...(this.hint && { hint: this.hint }) } };
  }
}

export const parseJson = (s, fallback = null) => (s == null ? fallback : JSON.parse(s));

// ── 한국 표준시(KST, UTC+9) 처리: 외부 TZ 라이브러리 없이 고정 오프셋 사용 ──
export const KST_OFFSET = '+09:00';
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export function assertDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw new ApiError(400, 'invalid_date', `날짜 형식이 잘못되었습니다: ${date}`, 'YYYY-MM-DD 형식(KST)으로 보내세요.');
  }
}

export function weekdayOf(date) {
  const [y, m, d] = date.split('-').map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

export const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};
export const fromMinutes = (min) =>
  `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** '2026-12-24T19:00:00+09:00' 같은 입력을 KST 기준 {date, time} 으로 정규화 */
export function toKst(isoLike) {
  const t = Date.parse(isoLike);
  if (Number.isNaN(t)) {
    throw new ApiError(400, 'invalid_datetime', `시각 형식이 잘못되었습니다: ${isoLike}`, 'ISO8601(예: 2026-12-24T19:00:00+09:00)로 보내세요.');
  }
  const k = new Date(t + 9 * 3600_000);
  const date = k.toISOString().slice(0, 10);
  const time = k.toISOString().slice(11, 16);
  return { date, time, iso: `${date}T${time}:00${KST_OFFSET}`, epoch: t };
}

export const kstIso = (date, time) => `${date}T${time}:00${KST_OFFSET}`;

/** 요청 본문 해시(멱등성 키 재사용 시 다른 요청인지 판별) */
export function stableHash(obj) {
  const norm = (v) =>
    Array.isArray(v)
      ? v.map(norm)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]))
        : v;
  return sha256(JSON.stringify(norm(obj)));
}
