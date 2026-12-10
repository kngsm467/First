import { serve } from '@hono/node-server';
import { openDb } from './db.js';
import { buildApp } from './app.js';
import { seedDemo } from './seed.js';
import { startWebhookDispatcher } from './events.js';

const port = Number(process.env.PORT ?? 8787);
const db = openDb();
if (process.env.SEED !== 'false') {
  const seeded = seedDemo(db);
  if (seeded) {
    console.log('데모 데이터 생성 완료. 가맹점 대시보드 토큰:');
    for (const m of seeded.merchants) console.log(`  ${m.name}: ${m.merchant_token}`);
    console.log(`데모 사용자 ${seeded.user.email} 토큰: ${seeded.user.user_token}`);
  }
}

startWebhookDispatcher(db);

serve({ fetch: buildApp(db).fetch, port }, (info) => {
  console.log(`Agent-Native Commerce 실행 중: http://localhost:${info.port}`);
  console.log(`  MCP 엔드포인트: http://localhost:${info.port}/mcp`);
  console.log(`  에이전트 문서:   http://localhost:${info.port}/llms.txt`);
});
