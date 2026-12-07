// 실제 API 키 없이 전체 흐름을 검증하는 테스트: 세 제공자의 응답 형식을 흉내 내는 가짜 서버를 띄움
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { spawn } = require('node:child_process');

const MOCK_PORT = 3901;
const APP_PORT = 3902;
const seen = []; // 가짜 서버가 받은 요청 기록

function alternates(msgs) {
  return msgs.every((m, i) => i === 0 || m.role !== msgs[i - 1].role) && msgs[0]?.role === 'user';
}

const mock = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const j = body ? JSON.parse(body) : {};
  const out = (o) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(o));
  };
  const isMemory = (sys) => /장기 기억|메모리 내보내기/.test(sys || '');
  if (req.url.startsWith('/openai/chat/completions')) {
    seen.push({ p: 'openai', sys: j.messages[0].content, msgs: j.messages.slice(1) });
    return out({ choices: [{ message: { content: `GPT가 답함 (메시지 ${j.messages.length}개)` }, finish_reason: 'stop' }] });
  }
  if (req.url.startsWith('/anthropic/messages')) {
    seen.push({ p: 'anthropic', sys: j.system, msgs: j.messages });
    assert.ok(alternates(j.messages), 'Anthropic 메시지가 user/assistant 교대가 아님');
    const text = isMemory(j.system) ? '["사용자는 서울에 산다"]' : `Claude가 답함 (메시지 ${j.messages.length}개)`;
    return out({ content: [{ type: 'text', text }], stop_reason: 'end_turn' });
  }
  if (req.url.startsWith('/gemini/models/') && req.url.includes(':generateContent')) {
    const msgs = j.contents.map((c) => ({ role: c.role === 'model' ? 'assistant' : 'user', content: c.parts[0].text }));
    seen.push({ p: 'gemini', sys: j.systemInstruction.parts[0].text, msgs });
    assert.ok(alternates(msgs), 'Gemini 메시지가 user/model 교대가 아님');
    return out({ candidates: [{ content: { parts: [{ text: `Gemini가 답함 (메시지 ${msgs.length}개)` }] }, finishReason: 'STOP' }] });
  }
  if (req.url.startsWith('/gemini/models')) return out({ models: [{ name: 'models/gemini-x', supportedGenerationMethods: ['generateContent'] }] });
  res.writeHead(404);
  res.end('{}');
});

async function chat(body) {
  const res = await fetch(`http://127.0.0.1:${APP_PORT}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await res.text())
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
}
const get = (p) => fetch(`http://127.0.0.1:${APP_PORT}${p}`).then((r) => r.json());
const post = (p, b) =>
  fetch(`http://127.0.0.1:${APP_PORT}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json());

(async () => {
  await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-ai-test-'));
  const base = `http://127.0.0.1:${MOCK_PORT}`;
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      autoMemory: true,
      memoryProvider: 'anthropic',
      providers: {
        openai: { apiKey: 'sk-test-openai', model: 'gpt-test', baseUrl: `${base}/openai` },
        anthropic: { apiKey: 'sk-ant-test', model: 'claude-test', baseUrl: `${base}/anthropic` },
        gemini: { apiKey: 'gm-test', model: 'gemini-test', baseUrl: `${base}/gemini` },
      },
    }),
  );
  const app = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(APP_PORT), MULTI_AI_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((r) => app.stdout.once('data', r));

  try {
    // 1) 키 마스킹
    const cfg = await get('/api/config');
    assert.ok(!JSON.stringify(cfg).includes('sk-ant-test'), '설정 응답에 키 원문이 노출됨');
    assert.ok(cfg.providers.anthropic.hasKey);

    // 2) 수동 메모리 → 시스템 프롬프트 주입
    await post('/api/memory', { text: '사용자 이름은 테스터다' });

    // 3) 단일 모드 (Claude) + 자동 메모리
    let ev = await chat({ message: '안녕, 나는 서울에 살아', mode: 'single', providers: ['anthropic'] });
    const convId = ev.find((e) => e.type === 'conversation').id;
    assert.strictEqual(ev.filter((e) => e.type === 'message').length, 1);
    assert.ok(ev.some((e) => e.type === 'memory' && e.added[0].text.includes('서울')), '자동 메모리 저장 실패');
    assert.ok(seen.find((s) => s.p === 'anthropic').sys.includes('사용자 이름은 테스터다'), '메모리가 시스템 프롬프트에 없음');

    // 4) 같은 대화에서 Gemini로 전환 → 이전 Claude 답변을 맥락으로 받음
    seen.length = 0;
    ev = await chat({ conversationId: convId, message: '방금 뭐라고 했지?', mode: 'single', providers: ['gemini'] });
    const g = seen.find((s) => s.p === 'gemini');
    assert.ok(g.msgs.some((m) => m.content.includes('[Claude의 답변]')), '전환 시 다른 AI 답변 맥락 누락');
    assert.ok(g.sys.includes('서울'), '자동 저장된 메모리가 다른 AI에 공유되지 않음');

    // 5) 토론 3라운드 + 종합
    seen.length = 0;
    ev = await chat({ conversationId: convId, message: '최고의 정렬 알고리즘은?', mode: 'debate', providers: ['openai', 'anthropic', 'gemini'], rounds: 3, synthesize: true, judge: 'anthropic' });
    let msgs = ev.filter((e) => e.type === 'message').map((e) => e.message);
    assert.strictEqual(msgs.length, 3 * 3 + 1, `토론 메시지 수 오류: ${msgs.length}`);
    assert.strictEqual(msgs.filter((m) => m.kind === 'synthesis').length, 1);
    assert.ok(seen.some((s) => s.p === 'openai' && s.msgs.at(-1).content.includes('[토론 3라운드]') && s.msgs.at(-1).content.includes('[Gemini의 답변]')));

    // 6) 릴레이 / AI끼리 대화
    for (const mode of ['relay', 'discussion', 'parallel']) {
      ev = await chat({ conversationId: convId, message: `${mode} 테스트`, mode, providers: ['gemini', 'openai', 'anthropic'], rounds: 2 });
      msgs = ev.filter((e) => e.type === 'message').map((e) => e.message);
      assert.strictEqual(msgs.length, mode === 'parallel' ? 3 : 6, `${mode} 메시지 수 오류`);
      assert.ok(msgs.every((m) => m.kind !== 'error'), `${mode} 오류: ${JSON.stringify(msgs.filter((m) => m.kind === 'error'))}`);
    }
    assert.deepStrictEqual(
      ev.filter((e) => e.type === 'message').length,
      3,
    );

    // 7) 저장된 대화 확인
    const conv = await get(`/api/conversations/${convId}`);
    assert.strictEqual(conv.turns.length, 6);

    // 8) 모델 목록 / 메모리 가져오기
    const models = await get('/api/models/gemini');
    assert.deepStrictEqual(models.models, ['gemini-x']);
    const imp = await post('/api/memory/import', { text: '- 커피를 좋아함\n- 개발자임\n', source: 'ChatGPT', useAI: false });
    assert.strictEqual(imp.added.length, 2);

    // 9) 키 없는 AI는 오류 카드로 처리되고 나머지는 정상
    await post('/api/config', { providers: { openai: { clearKey: true } } });
    ev = await chat({ conversationId: convId, message: '키 없음 테스트', mode: 'parallel', providers: ['openai', 'gemini'] });
    msgs = ev.filter((e) => e.type === 'message').map((e) => e.message);
    assert.ok(msgs.find((m) => m.provider === 'openai').kind === 'error');
    assert.ok(msgs.find((m) => m.provider === 'gemini').kind === 'answer');

    console.log('✅ 모든 테스트 통과');
  } finally {
    app.kill();
    mock.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error('❌', e);
  process.exit(1);
});
