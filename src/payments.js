// 결제 어댑터. MVP 는 모의(mock) 결제. 실서비스에서는 PG(빌링키) 연동으로 이 파일만 교체한다.
import { ApiError, newId } from './util.js';

export function charge(user, amount, memo) {
  if (amount <= 0) return null;
  if (user.payment_method === 'mock_declined') {
    throw new ApiError(402, 'payment_declined', '결제가 거절되었습니다.', '사용자에게 결제수단을 확인하도록 안내하세요.');
  }
  return { payment_ref: newId('pay'), amount, memo };
}

export function refund(paymentRef, amount) {
  if (!paymentRef || amount <= 0) return null;
  return { refund_ref: newId('rfd'), payment_ref: paymentRef, amount };
}
