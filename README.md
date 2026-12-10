# Agent-Native Commerce (MVP)

**AI 에이전트가 사람 대신 예약·쇼핑·주문을 "정식으로" 처리하는 플랫폼.**
화면 긁기나 전화 대신 구조화된 API·MCP로 들어오고, 사용자가 승인한 **위임장 범위 안에서만** 결제한다.

> 2026년 12월 기준 쿠팡(12/4 시행)·네이버는 외부 AI 에이전트를 차단했고, 통신3사·네이버 고객센터도 AI 대리 전화를 제한하고 있다.
> 막는 이유는 크게 세 가지다. 이 프로젝트는 그 세 가지를 **처음부터 구조로 해결**한 플랫폼이다.

| 기존 플랫폼이 AI를 막는 이유 | 이 플랫폼의 해결 방식 |
|---|---|
| **책임 소재 불명확** (누가 누구 대신 무엇을 했나) | 위임장(mandate): 권한(예약/주문/취소)·1회 한도·일 한도·확인 기준 금액 + 모든 행동의 감사 로그 |
| **신원 불명 봇·계정 도용** | 에이전트 등록제 + Ed25519 요청 서명(RFC 9421, Web Bot Auth와 같은 방식, nonce로 재전송 차단) → 서명 에이전트 등급 |
| **노쇼·허위 예약 부담** | 가게가 방문 완료/노쇼로 마감하고, 노쇼가 쌓인 고객은 AI 예약을 제한. 사장님 화면에 에이전트별 노쇼율 표시 |
| **광고 수익 붕괴** (AI는 배너를 안 본다) | 광고 대신 거래 수수료·예약 수수료로 수익 (가맹점 장부 자동 기록) |

## 빠른 시작

```bash
npm install
npm run demo     # 시나리오 데모: AI 비서가 MCP로 예약·포장주문·쇼핑·고액 확인까지 처리
npm test         # 테스트 37개 (MCP 2026-07-28 신규 + 2025 구형 클라이언트 모두 검증, 실행 시각과 무관하게 통과)
npm start        # http://localhost:8787 (데모 가게·사용자 자동 생성, 토큰은 콘솔에 출력)
```

Node.js 22.13 이상 필요(내장 `node:sqlite` 사용, 네이티브 빌드 없음).

데모 실행 결과(한국 시각 새벽에 실행한 예 — 카페가 문을 닫아 다음 영업 시각으로 예약 주문):

```
사용자 │ "토요일 저녁 7시 한식당 4명 예약하고, 커피 2잔 포장, 머그컵 2개도 주문해줘."
AI     │ MCP 연결 (프로토콜 2026-07-28), 도구 15개 확인
AI     │ 권한 요청 → 승인 링크 전달: http://127.0.0.1:…/consent/mdt_…
사용자 │ 승인 (1회 10만원, 하루 20만원, 5만원 초과는 내가 직접 확인)
AI     │ 토요일 19시 전후 4명 가능한 한식당 1곳 중 '데모 한식당 온기' 19:00 선택 (무료취소 3시간 전까지)
AI     │ 데모 한식당 온기 2026-12-12 19:00 4명 예약 → confirmed (전화 0통)
AI     │ 지금은 데모 커피 빈스 영업시간이 아님(merchant_closed) → 12-11 08:00 픽업으로 예약 주문
AI     │ 데모 커피 빈스 아메리카노 2잔 9,000원 → paid, 픽업 12-11 08:00
AI     │ 머그 1건 비교 → '세라믹 머그컵 350ml' 2개: 상품 24,000원 + 배송 3,000원 = 27,000원
AI     │ 주문 → paid
AI     │ 데모 스시 하루 2명 보증금 60,000원 → awaiting_user (5만원 초과라 사용자 확인 필요)
사용자 │ 확인 → confirmed
AI     │ 알림 6건 수신: mandate.approved, reservation.confirmed, order.paid, order.accepted
```

## 세 종류의 이용자

| 누가 | 어디서 | 하는 일 |
|---|---|---|
| **AI 에이전트** | `/mcp` (MCP), `/v1/*` (REST), `/llms.txt`, `/openapi.json` | 검색 → 위임장 요청 → 예약·주문·취소, 상태 변경 알림(피드·웹훅) 수신 |
| **사용자(사람)** | `/consent/{mandate_id}`, `/me` | 에이전트 권한 승인(한도는 낮추기만 가능)·철회, 고액 결제 최종 확인, AI가 한 일 전체 기록 |
| **사장님(가맹점)** | `/dashboard` | 예약·주문 확인, 접수/완료·방문 완료/노쇼 처리, 가격·재고 수정, 바쁠 때 AI 주문 일시 중지, 에이전트별 매출·노쇼율 |

## 표준 흐름

```
탐색(무료·부작용 없음)            위임                    실행                              사후
search_available_slots  →  request_mandate      →  create_reservation           →  list_events
search_merchants            → approve_url 을 사용자에게   quote_order → create_order        (또는 웹훅)
search_items                → get_mandate = active        cancel_* / get_*
check_availability / get_merchant(정책 수치)
```

- **금액**: 원(KRW) 정수, 부가세 포함 판매가. **시각**: KST(+09:00).
- **멱등성**: 예약·주문 생성 요청에는 `Idempotency-Key`(MCP는 `idempotency_key`)가 필수다. 재시도할 때 같은 키를 쓰면 중복 결제가 생기지 않는다.
- **가격 변동 방지**: `expected_total`이 현재 금액과 다르면 결제하지 않고 `409 price_changed`를 돌려준다.
- **사용자 최종 확인**: 금액이 위임장의 `confirm_above`를 넘으면 `awaiting_user` 상태로 자리·재고를 잡아 둔다. 기본 30분 안에 확인하지 않으면 자동 만료된다.
- **영업시간**: 포장·배달 주문은 가게 영업시간 안에서만 받는다. 문을 닫았으면 `merchant_closed`와 함께 `details.next_open_at`(다음 영업 시각)을 돌려준다. 에이전트는 사용자 동의를 받아 그 시각으로 예약 주문할 수 있다.
- **오류**: 모든 오류는 `{"error": {"code", "message", "hint", "details"?}}` 형식이다. 에이전트는 `code`로 분기하고 `hint`대로 조치하면 된다.

### 상태 변경 알림 (에이전트가 반복 조회하지 않아도 됨)

- **피드**: `list_events` / `GET /v1/events?after=<seq>` — 오래된 순, `next_after`를 다음 호출에 넘긴다.
- **웹훅**: `PUT /v1/agents/me/webhook {"url":"https://..."}` → `webhook_secret` 발급. 서명 헤더는 `X-Webhook-Signature: t=<초>,v1=<HMAC-SHA256(secret, "t.본문")>`(검증 도우미 `verifyWebhook`). 실패하면 10초·1분·5분·30분·2시간·6시간 간격으로 재시도한다. 내부망 주소(SSRF)는 등록할 수 없다.
- **이벤트 종류**: `mandate.approved|denied|revoked`, `order.paid|accepted|fulfilled|cancelled|expired`, `reservation.confirmed|cancelled|expired|completed|no_show`

### 상태 흐름

```
주문:  awaiting_user ─(사용자 확인)→ paid ─(가게 접수)→ accepted ─(완료)→ fulfilled
            └─(30분 경과)→ expired       └─(취소: 접수 전까지, 전액 환불·재고 복원)→ cancelled
예약:  awaiting_user ─(사용자 확인)→ confirmed ─(예약 시각 후 가게 마감)→ completed | no_show
            └─(30분 경과)→ expired       └─(취소: 무료 기한 전이면 보증금 환불, 이후면 가게 귀속)→ cancelled
```

## AI 에이전트 연결

**MCP** (Claude·ChatGPT 등 MCP 지원 클라이언트)
- URL: `https://<도메인>/mcp` (Streamable HTTP)
- 헤더: `Authorization: Bearer <api_key>`
- 공식 TypeScript SDK v2(`@modelcontextprotocol/server` 2.4.0)를 쓰며, 2026-07-28 신규 클라이언트와 2025년 구형 클라이언트를 모두 받는다.

**키 발급**
```bash
curl -X POST localhost:8787/v1/agents/register \
  -H 'content-type: application/json' \
  -d '{"name":"내 비서","operator":"우리회사","public_key":"-----BEGIN PUBLIC KEY-----..."}'
```
`public_key`(Ed25519)를 등록하면 모든 요청에 서명이 필요하다. 서명 파라미터에는 요청마다 새 `nonce`를 넣어야 하고, 같은 nonce를 다시 쓰면 재전송 공격으로 보고 거부한다. 대신 `signed` 등급이 되어 요청 한도가 분당 120회에서 600회로 오르고, 사용자 승인 화면에 "서명 검증됨"으로 표시된다. 서명 방법은 `src/signing.js`를 참고하면 된다.

## 수익 모델 (설정값)

| 항목 | 환경변수 | 기본값 | 비고 |
|---|---|---|---|
| 주문 수수료율 | `ORDER_FEE_RATE` | 0.03 | **예시 값.** 상품 금액(배송비 제외) 기준 |
| 예약 확정 수수료 | `RESERVATION_FEE` | 500원/건 | **예시 값** |
| 요청 한도 | `RATE_LIMIT_BASIC` / `RATE_LIMIT_SIGNED` | 120 / 600회/분 | |
| 확인 대기 만료 | `HOLD_MINUTES` | 30분 | |
| 같은 IP 가입 한도 | `SIGNUPS_PER_HOUR` | 20회/시간 | 에이전트·사용자·가맹점 가입 남용 방지 |
| 프록시 뒤 실제 IP 신뢰 | `TRUST_PROXY` | false | 리버스 프록시 뒤에서만 true |
| 개발용 http 웹훅 허용 | `ALLOW_INSECURE_WEBHOOKS` | false | 운영에서는 켜지 말 것 |

수수료는 가맹점 장부(`ledger`)에 기록되고 취소 시 자동으로 역분개된다. 실제 요율은 경쟁 플랫폼의 실제 수수료와 비교한 뒤 정해야 한다. 위 기본값은 근거가 있는 업계 기준이 아니다.

## 코드 구조

```
src/
  server.js        실행 진입점(데모 데이터 생성)
  app.js           HTTP 라우팅: REST·MCP·문서·화면
  mcp.js           MCP 도구 15개 정의(설명·스키마·annotations)
  ops.js           REST와 MCP가 공유하는 에이전트 작업 계층
  auth.js          에이전트/사용자/가맹점 인증, RFC 9421 서명 검증, 요청 한도
  mandates.js      위임장: 요청·승인·철회·한도 검사
  catalog.js       가맹점·상품 검색, 예약 가능 시간 계산(슬롯·수용량·점유시간)
  reservations.js  예약 생성·확인·취소(보증금·무료취소 기한)
  orders.js        견적·주문·결제·취소, 가맹점 접수/완료
  holds.js         확인 대기 만료 처리
  events.js        상태 변경 이벤트(아웃박스), 피드, 웹훅 서명·전송·재시도
  idempotency.js   멱등성 키
  payments.js      결제 어댑터(현재 모의 결제)
  signing.js       에이전트 측 요청 서명 도우미
  db.js            SQLite 스키마
public/            llms.txt, 사용자 승인 화면, 내 에이전트 관리(/me), 사장님 대시보드
examples/          시나리오 데모
test/              REST·MCP·서명 테스트
```

## MVP의 한계와 다음 단계

실서비스로 가기 전에 반드시 바꿔야 하는 것:

1. **결제**: `src/payments.js`는 모의 결제다. 국내 PG 빌링키 연동으로 교체해야 한다. 결제대행 구조와 전자금융 관련 요건은 PG사·법률 검토가 필요하다.
2. **사용자 인증**: 데모 토큰 대신 로그인·본인인증으로 교체해야 한다. MCP 쪽은 OAuth(MCP 인가 스펙)를 붙여 에이전트가 사용자 동의를 표준 방식으로 받게 한다.
3. **개인정보**: 주소·연락처를 가맹점과 에이전트에 넘기는 범위, 위임장 동의 문구, 보관 기간을 개인정보보호법 기준으로 정리해야 한다.
4. **위임장 요청 시 이메일 존재 여부 노출**: 지금은 없는 이메일에 404를 돌려주므로 가입 여부를 추측할 수 있다. 실서비스에서는 결과와 무관하게 같은 응답을 주고, 알림으로 승인받는 방식으로 바꿔야 한다.
5. **규모**: SQLite·메모리 요청 한도는 단일 서버용이다. 서버를 여러 대로 늘리면 Postgres와 Redis로 옮겨야 한다. 웹훅 전송도 지금은 같은 프로세스 안에서 돈다.
6. **웹훅 SSRF**: 등록할 때 주소 형식을 검사하지만, 공인 도메인이 나중에 내부 IP를 가리키도록 바뀌는 경우(DNS rebinding)까지는 막지 못한다. 운영에서는 웹훅을 내부망과 분리된 송신 전용 프록시로 내보내야 한다.
7. **외부 표준 호환**: OpenAI·Stripe ACP(체크아웃)와 Google UCP(카탈로그·체크아웃) 어댑터를 붙이면 대형 AI 쪽 유입을 받을 수 있다. 에이전트 간 협업용 A2A 카드도 추가할 수 있다.
8. **유통 채널**: 카카오 PlayMCP처럼 MCP 서버를 모아 둔 곳에 등록하면 에이전트 사용자에게 노출된다.

데모 데이터의 가게 이름과 가격은 모두 가상이다.
