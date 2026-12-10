// 운영 설정. 수수료 값은 "예시 기본값"이며 실제 요율은 시장 비교 후 확정해야 한다.
export const config = {
  // 주문(쇼핑·음식) 성사 시 가맹점에 청구하는 수수료율 — 예시 기본값
  orderFeeRate: Number(process.env.ORDER_FEE_RATE ?? 0.03),
  // 예약 1건 확정 시 가맹점에 청구하는 고정 수수료(원) — 예시 기본값
  reservationFee: Number(process.env.RESERVATION_FEE ?? 500),
  // 에이전트 등급별 분당 요청 한도
  rateLimitPerMin: {
    basic: Number(process.env.RATE_LIMIT_BASIC ?? 120),
    signed: Number(process.env.RATE_LIMIT_SIGNED ?? 600),
  },
  // 같은 IP 에서 시간당 에이전트/사용자/가맹점 가입 허용 횟수
  signupsPerHourPerIp: Number(process.env.SIGNUPS_PER_HOUR ?? 20),
  // 리버스 프록시 뒤에서만 true: X-Forwarded-For 첫 값을 클라이언트 IP 로 신뢰
  trustProxy: process.env.TRUST_PROXY === 'true',
  // 개발용: http·사설망 웹훅 허용(운영에서는 절대 켜지 말 것)
  allowInsecureWebhooks: process.env.ALLOW_INSECURE_WEBHOOKS === 'true',
  // 서명 요청의 created 허용 오차(초)
  signatureMaxSkewSec: 300,
  // 위임장 요청 후 사용자 승인 대기 만료(시간)
  mandateDefaultDays: 30,
  publicBaseUrl: process.env.PUBLIC_BASE_URL ?? 'http://localhost:8787',
};
