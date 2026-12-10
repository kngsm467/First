// SQLite 저장소 (Node 22 내장 node:sqlite, 별도 네이티브 의존성 없음)
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- AI 에이전트(운영 주체 단위로 등록). api_key 는 해시만 저장.
CREATE TABLE IF NOT EXISTS agents (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  operator      TEXT NOT NULL,           -- 에이전트를 운영하는 회사/개인
  contact_url   TEXT,
  api_key_hash  TEXT NOT NULL UNIQUE,
  public_key    TEXT,                    -- Ed25519 공개키(PEM). 있으면 요청 서명 검증 → signed 등급
  tier          TEXT NOT NULL DEFAULT 'basic', -- basic | signed
  status        TEXT NOT NULL DEFAULT 'active', -- active | suspended
  created_at    TEXT NOT NULL
);

-- 최종 사용자(사람). 실서비스에서는 OAuth/본인인증으로 대체.
CREATE TABLE IF NOT EXISTS users (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  email          TEXT NOT NULL UNIQUE,
  token_hash     TEXT NOT NULL UNIQUE,
  payment_method TEXT NOT NULL DEFAULT 'mock_card', -- 실서비스: PG 빌링키
  default_address TEXT,
  created_at     TEXT NOT NULL
);

-- 위임장: 사용자가 특정 에이전트에게 무엇을 얼마까지 맡겼는지
CREATE TABLE IF NOT EXISTS mandates (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id),
  agent_id          TEXT NOT NULL REFERENCES agents(id),
  scopes            TEXT NOT NULL,       -- JSON 배열: reserve, order, cancel
  max_amount_per_tx INTEGER NOT NULL,    -- 1회 결제 한도(원)
  daily_limit       INTEGER NOT NULL,    -- 24시간 누적 한도(원)
  confirm_above     INTEGER NOT NULL,    -- 이 금액 초과 시 사용자 확인 필요(원)
  status            TEXT NOT NULL,       -- requested | active | denied | revoked | expired
  purpose           TEXT,                -- 에이전트가 밝힌 요청 사유
  expires_at        TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  decided_at        TEXT
);

CREATE TABLE IF NOT EXISTS merchants (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  category      TEXT NOT NULL,           -- restaurant | cafe | beauty | retail | ...
  description   TEXT,
  address       TEXT,
  phone         TEXT,
  capabilities  TEXT NOT NULL,           -- JSON 배열: reservation, pickup, delivery, shipping
  policies      TEXT NOT NULL,           -- JSON: 취소/환불/노쇼 규칙(기계가 읽을 수 있는 수치)
  reservation_config TEXT,               -- JSON: 영업시간·슬롯·수용량·보증금
  delivery_config    TEXT,               -- JSON: 배송비·최소주문금액 등
  owner_token_hash   TEXT NOT NULL UNIQUE,
  status        TEXT NOT NULL DEFAULT 'active', -- active | paused(AI 주문·예약 일시 중지)
  created_at    TEXT NOT NULL
);

-- 상품(쇼핑)과 메뉴(주문)를 하나의 카탈로그로
CREATE TABLE IF NOT EXISTS items (
  id           TEXT PRIMARY KEY,
  merchant_id  TEXT NOT NULL REFERENCES merchants(id),
  type         TEXT NOT NULL,            -- product | menu
  name         TEXT NOT NULL,
  description  TEXT,
  price        INTEGER NOT NULL,         -- 원(KRW), 부가세 포함 판매가
  stock        INTEGER,                  -- NULL = 재고 관리 안 함
  attributes   TEXT NOT NULL DEFAULT '{}',
  active       INTEGER NOT NULL DEFAULT 1,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_merchant ON items(merchant_id);

CREATE TABLE IF NOT EXISTS reservations (
  id           TEXT PRIMARY KEY,
  merchant_id  TEXT NOT NULL REFERENCES merchants(id),
  user_id      TEXT NOT NULL REFERENCES users(id),
  agent_id     TEXT NOT NULL REFERENCES agents(id),
  mandate_id   TEXT NOT NULL REFERENCES mandates(id),
  start_at     TEXT NOT NULL,            -- ISO8601 +09:00
  party_size   INTEGER NOT NULL,
  deposit      INTEGER NOT NULL DEFAULT 0,
  notes        TEXT,
  status       TEXT NOT NULL,            -- awaiting_user | confirmed | cancelled | completed | no_show | expired
  payment_ref  TEXT,
  platform_fee INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_res_slot ON reservations(merchant_id, start_at);

CREATE TABLE IF NOT EXISTS orders (
  id           TEXT PRIMARY KEY,
  merchant_id  TEXT NOT NULL REFERENCES merchants(id),
  user_id      TEXT NOT NULL REFERENCES users(id),
  agent_id     TEXT NOT NULL REFERENCES agents(id),
  mandate_id   TEXT NOT NULL REFERENCES mandates(id),
  fulfillment  TEXT NOT NULL,            -- shipping | pickup | delivery
  lines        TEXT NOT NULL,            -- JSON: [{item_id,name,unit_price,quantity,line_total}]
  subtotal     INTEGER NOT NULL,
  delivery_fee INTEGER NOT NULL,
  total        INTEGER NOT NULL,
  address      TEXT,
  pickup_at    TEXT,
  notes        TEXT,
  status       TEXT NOT NULL,            -- awaiting_user | paid | accepted | fulfilled | cancelled
  payment_ref  TEXT,
  platform_fee INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- 에이전트 재시도 시 중복 결제/예약 방지
CREATE TABLE IF NOT EXISTS idempotency (
  agent_id     TEXT NOT NULL,
  key          TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response     TEXT NOT NULL,
  status_code  INTEGER NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (agent_id, key)
);

-- 플랫폼 수익 장부(가맹점에 청구할 수수료)
CREATE TABLE IF NOT EXISTS ledger (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  merchant_id  TEXT NOT NULL,
  agent_id     TEXT NOT NULL,
  ref_type     TEXT NOT NULL,            -- order | reservation
  ref_id       TEXT NOT NULL,
  gross        INTEGER NOT NULL,
  fee          INTEGER NOT NULL,
  kind         TEXT NOT NULL,            -- fee | fee_reversal
  created_at   TEXT NOT NULL
);

-- 서명 요청 재사용(replay) 방지용 nonce
CREATE TABLE IF NOT EXISTS signature_nonces (
  agent_id   TEXT NOT NULL,
  nonce      TEXT NOT NULL,
  expires_at INTEGER NOT NULL,           -- epoch ms
  PRIMARY KEY (agent_id, nonce)
);

-- 에이전트에게 보내는 상태 변경 알림(아웃박스). 웹훅 전송 + 폴링 피드 겸용
CREATE TABLE IF NOT EXISTS events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  agent_id     TEXT NOT NULL,
  type         TEXT NOT NULL,            -- order.paid, reservation.confirmed, mandate.approved ...
  data         TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  delivery     TEXT NOT NULL DEFAULT 'none', -- none | pending | delivered | failed
  attempts     INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,               -- epoch ms
  last_error   TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_agent ON events(agent_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_delivery ON events(delivery, next_attempt_at);

-- 분쟁 대응용 감사 로그: 누가(에이전트) 누구 대신(사용자) 무엇을 했는지
CREATE TABLE IF NOT EXISTS audit_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           TEXT NOT NULL,
  actor_type   TEXT NOT NULL,            -- agent | user | merchant | system
  actor_id     TEXT,
  on_behalf_of TEXT,
  mandate_id   TEXT,
  action       TEXT NOT NULL,
  target       TEXT,
  detail       TEXT
);
`;

// 기존 DB 파일에 나중에 추가된 컬럼을 채워 넣는 간단한 마이그레이션
const COLUMN_MIGRATIONS = [
  ['agents', 'webhook_url', 'TEXT'],
  ['agents', 'webhook_secret', 'TEXT'],
];

export function openDb(path = process.env.DB_PATH ?? 'data/platform.db') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  for (const [table, column, type] of COLUMN_MIGRATIONS) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  return db;
}

/** BEGIN IMMEDIATE … COMMIT 로 감싸 재고/좌석 경합을 막는다. */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
