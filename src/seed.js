// 데모 데이터(가상의 가게·가격). 실제 업체와 무관하다.
import { registerMerchant, upsertItems } from './merchants.js';
import { registerUser } from './auth.js';

const everyday = (open, close, closedOn = []) =>
  Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, closedOn.includes(d) ? null : [open, close]]));

export const DEMO_MERCHANTS = [
  {
    name: '데모 한식당 온기',
    category: 'restaurant',
    description: '정식·찌개 전문 한식당. 예약, 포장, 배달 가능.',
    address: '서울 종로구 데모로 1',
    capabilities: ['reservation', 'pickup', 'delivery'],
    reservation_config: { slot_minutes: 30, duration_minutes: 90, capacity: 24, unit: 'seat', max_party: 8, min_lead_minutes: 60, max_days_ahead: 30, deposit_per_person: 0, hours: everyday('11:30', '21:30', ['mon']) },
    delivery_config: { hours: everyday('11:30', '21:00', ['mon']), pickup: { lead_minutes: 20 }, delivery: { fee: 3000, min_order: 15000 } },
    policies: { reservation: { free_cancel_hours: 3, max_no_shows: 2, no_show: '최근 180일 노쇼 2회 이상 고객은 AI 예약 불가' }, order: { cancel_until: 'paid(가게 접수 전)' } },
    items: [
      { type: 'menu', name: '불고기 정식', price: 13000, attributes: { spicy: false } },
      { type: 'menu', name: '김치찌개', price: 9000, attributes: { spicy: true } },
      { type: 'menu', name: '된장찌개', price: 9000, attributes: { spicy: false } },
      { type: 'menu', name: '제육볶음 정식', price: 12000, attributes: { spicy: true } },
    ],
  },
  {
    name: '데모 스시 하루',
    category: 'restaurant',
    description: '카운터 10석 오마카세. 1인 보증금 30,000원, 48시간 전까지 무료 취소.',
    address: '서울 강남구 데모로 2',
    capabilities: ['reservation'],
    reservation_config: { slot_minutes: 60, duration_minutes: 120, capacity: 10, unit: 'seat', max_party: 4, min_lead_minutes: 180, max_days_ahead: 30, deposit_per_person: 30000, hours: everyday('12:00', '22:00', ['sun']) },
    policies: { reservation: { free_cancel_hours: 48, no_show: '보증금 미환불' } },
    items: [{ type: 'menu', name: '디너 오마카세(1인)', price: 120000 }],
  },
  {
    name: '데모 헤어 라온',
    category: 'beauty',
    description: '디자이너 3명. 예약 1건당 1명의 디자이너 배정.',
    address: '서울 마포구 데모로 3',
    capabilities: ['reservation'],
    reservation_config: { slot_minutes: 30, duration_minutes: 60, capacity: 3, unit: 'booking', max_party: 1, min_lead_minutes: 60, max_days_ahead: 14, deposit_per_person: 0, hours: everyday('10:00', '20:00', ['tue']) },
    policies: { reservation: { free_cancel_hours: 2 } },
    items: [
      { type: 'menu', name: '남성 커트', price: 22000 },
      { type: 'menu', name: '여성 커트', price: 28000 },
    ],
  },
  {
    name: '데모 리빙 모노',
    category: 'retail',
    description: '생활용품 온라인 스토어. 30,000원 이상 무료배송.',
    address: '경기 성남시 데모로 4',
    capabilities: ['shipping'],
    delivery_config: { shipping: { fee: 3000, free_over: 30000 } },
    policies: { order: { cancel_until: 'paid(출고 전)', return_days: 7 } },
    items: [
      { type: 'product', name: '세라믹 머그컵 350ml', price: 12000, stock: 40, attributes: { color: 'white' } },
      { type: 'product', name: '스테인리스 텀블러 500ml', price: 24000, stock: 15, attributes: { color: 'silver' } },
      { type: 'product', name: '린넨 행주 3장 세트', price: 9900, stock: 100 },
      { type: 'product', name: '원목 도마 (중)', price: 32000, stock: 2 },
    ],
  },
  {
    name: '데모 커피 빈스',
    category: 'cafe',
    description: '테이크아웃 전문. 주문 후 10분 뒤 픽업.',
    address: '서울 성동구 데모로 5',
    capabilities: ['pickup'],
    delivery_config: { hours: everyday('08:00', '21:00'), pickup: { lead_minutes: 10 } },
    policies: { order: { cancel_until: 'paid(제조 시작 전)' } },
    items: [
      { type: 'menu', name: '아메리카노', price: 4500 },
      { type: 'menu', name: '카페라테', price: 5000 },
      { type: 'menu', name: '바닐라빈 라테', price: 5800 },
    ],
  },
];

export function seedDemo(db) {
  if (db.prepare('SELECT COUNT(*) n FROM merchants').get().n > 0) return null;
  const merchants = DEMO_MERCHANTS.map(({ items, ...m }) => {
    const reg = registerMerchant(db, m);
    upsertItems(db, { id: reg.merchant_id }, items);
    return { name: m.name, ...reg };
  });
  const user = { email: 'demo@example.com', ...registerUser(db, { name: '데모 사용자', email: 'demo@example.com', default_address: '서울 중구 데모로 9' }) };
  return { merchants, user };
}
