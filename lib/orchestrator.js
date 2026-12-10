// 대화 모드 실행기: 단일 · 동시 · 토론 · 릴레이 · AI끼리 대화 + 종합 정리 + 자동 메모리
const store = require('./store');
const { LABELS, getAdapter } = require('./providers');

const MODES = ['single', 'parallel', 'debate', 'relay', 'discussion'];

// ---------- 시스템 프롬프트 (공유 메모리 주입) ----------
function buildSystem(provider, cfg) {
  const others = Object.keys(LABELS)
    .filter((p) => p !== provider)
    .map((p) => LABELS[p])
    .join(', ');
  const memories = store.listMemory().filter((m) => m.enabled);
  const parts = [
    `당신은 ${LABELS[provider]}입니다. 사용자는 하나의 앱에서 여러 AI(${LABELS[provider]}, ${others})를 함께 사용합니다.`,
    '대화 기록에 "[다른 AI 이름]"으로 표시된 내용은 다른 AI가 작성한 것입니다. 필요하면 동의·반박·보완하세요.',
    `현재 시각: ${new Date().toISOString()}`,
  ];
  if (memories.length) {
    let block = '';
    for (const m of memories) {
      const line = `- ${m.text}\n`;
      if (block.length + line.length > 12000) break;
      block += line;
    }
    parts.push(`[공유 메모리 — 모든 AI가 함께 쓰는, 사용자에 대해 기억하고 있는 정보]\n${block.trim()}`);
  }
  if (cfg.globalInstructions?.trim()) parts.push(`[사용자 공통 지침]\n${cfg.globalInstructions.trim()}`);
  const own = cfg.providers[provider]?.instructions?.trim();
  if (own) parts.push(`[${LABELS[provider]} 전용 지침]\n${own}`);
  return parts.join('\n\n');
}

// ---------- 이전 턴 기록을 특정 AI 시점으로 변환 ----------
function turnFinal(turn) {
  const ok = turn.messages.filter((m) => m.kind !== 'error');
  return ok.find((m) => m.kind === 'synthesis') || ok[ok.length - 1];
}

function historyFor(provider, turns, limit = 20) {
  const msgs = [];
  for (const t of turns.slice(-limit)) {
    const mine = t.messages.filter((m) => m.provider === provider && m.kind !== 'error').pop();
    const fin = turnFinal(t);
    if (fin && fin.provider !== provider) {
      // 다른 AI의 최종 답변(또는 종합)을 참고 정보로 전달
      msgs.push({ role: 'user', content: t.userMessage });
      if (mine) msgs.push({ role: 'assistant', content: mine.content });
      msgs.push({ role: 'user', content: `[${LABELS[fin.provider]}${fin.kind === 'synthesis' ? ' · 종합' : ''}의 답변]\n${fin.content}` });
      msgs.push({ role: 'assistant', content: '(참고했습니다.)' });
    } else {
      msgs.push({ role: 'user', content: t.userMessage });
      if (mine) msgs.push({ role: 'assistant', content: mine.content });
      else msgs.push({ role: 'assistant', content: '(이 질문에는 답하지 않았습니다.)' });
    }
  }
  return msgs;
}

// ---------- 단일 호출 ----------
async function callAI(provider, messages, cfg, signal) {
  const pc = cfg.providers[provider];
  if (!pc?.apiKey) throw new Error(`${LABELS[provider]} API 키가 설정되지 않았습니다.`);
  return getAdapter(provider).chat(pc, {
    system: buildSystem(provider, cfg),
    messages,
    maxTokens: Number(cfg.maxTokens) || 16000,
    signal,
  });
}

class Cancelled extends Error {}

async function step(turn, emit, cfg, provider, messages, meta, signal) {
  if (signal?.aborted) throw new Cancelled('사용자가 중지했습니다.');
  const started = Date.now();
  emit({ type: 'pending', provider, round: meta.round, kind: meta.kind });
  let msg;
  try {
    const { text, truncated, usage } = await callAI(provider, messages, cfg, signal);
    msg = { provider, content: text, model: cfg.providers[provider].model, ms: Date.now() - started, usage, truncated, ...meta };
  } catch (e) {
    if (signal?.aborted) throw new Cancelled('사용자가 중지했습니다.');
    msg = {
      provider,
      content: String(e.message || e),
      model: cfg.providers[provider].model,
      ms: Date.now() - started,
      ...meta,
      phase: meta.kind,
      kind: 'error',
    };
  }
  msg.id = store.id();
  turn.messages.push(msg);
  emit({ type: 'message', message: msg });
  return msg;
}

const quote = (m) => `[${LABELS[m.provider]}의 답변]\n${m.content}`;

// ---------- 모드별 실행 ----------
async function runTurn({ conv, userMessage, mode, providers, rounds, synthesize, judge, signal }, emit) {
  const cfg = store.getConfig();
  if (!MODES.includes(mode)) throw new Error(`알 수 없는 모드: ${mode}`);
  providers = providers.filter((p) => LABELS[p]);
  if (!providers.length) throw new Error('AI를 하나 이상 선택하세요.');
  if (mode === 'single') providers = providers.slice(0, 1);
  rounds = Math.max(1, Math.min(Number(rounds) || 1, 6));

  const prior = conv.turns.slice();
  const turn = { id: store.id(), userMessage, mode, providers, rounds, createdAt: new Date().toISOString(), messages: [] };
  conv.turns.push(turn);
  if (conv.turns.length === 1 && conv.title === '새 대화') conv.title = userMessage.slice(0, 40);
  store.saveConversation(conv); // 질문과 제목을 먼저 저장 (중간에 실패·중지해도 남도록)
  emit({ type: 'turn', title: conv.title, turn: { ...turn, messages: [] } });

  const base = (p) => [...historyFor(p, prior), { role: 'user', content: userMessage }];

  try {
    await runModes();
  } catch (e) {
    if (!(e instanceof Cancelled)) throw e;
    // 중지: 지금까지 받은 답변만 저장하고 추가 호출(메모리 추출 포함)은 하지 않음
    turn.cancelled = true;
    store.saveConversation(conv);
    emit({ type: 'cancelled' });
    return turn;
  }

  store.saveConversation(conv);

  if (cfg.autoMemory) {
    try {
      const added = await extractMemory(cfg, prior, userMessage, signal);
      if (added.length) emit({ type: 'memory', added });
    } catch (e) {
      if (!signal?.aborted) emit({ type: 'memory_error', error: String(e.message || e) });
    }
  }
  return turn;

  async function runModes() {
    if (mode === 'single' || mode === 'parallel') {
      await Promise.all(providers.map((p) => step(turn, emit, cfg, p, base(p), { round: 1, kind: 'answer' }, signal)));
    }

    if (mode === 'debate') {
      // 1라운드: 각자 독립 답변 → 2라운드~: 서로의 답을 보고 비판·수정
      let latest = await Promise.all(providers.map((p) => step(turn, emit, cfg, p, base(p), { round: 1, kind: 'answer' }, signal)));
      for (let r = 2; r <= rounds; r++) {
        const prev = latest;
        latest = await Promise.all(
          providers.map((p) => {
            const own = prev.find((m) => m.provider === p && m.kind !== 'error');
            const others = prev.filter((m) => m.provider !== p && m.kind !== 'error');
            const msgs = base(p);
            if (own) msgs.push({ role: 'assistant', content: own.content });
            msgs.push({
              role: 'user',
              content:
                `[토론 ${r}라운드] 같은 질문에 대한 다른 AI들의 답변입니다.\n\n${others.map(quote).join('\n\n') || '(다른 답변 없음)'}\n\n` +
                '다른 답변의 오류·누락은 구체적으로 지적하고, 옳은 점은 받아들여 당신의 답변을 개선하세요. ' +
                '먼저 "동의/반박 요점"을 짧게 쓰고, 이어서 "수정된 최종 답변"을 작성하세요.',
            });
            return step(turn, emit, cfg, p, msgs, { round: r, kind: 'answer' }, signal);
          }),
        );
      }
    }

    if (mode === 'relay' || mode === 'discussion') {
      // 선택한 순서대로 차례로 이어받음 (릴레이: 답변 개선 / 대화: 자유 토의)
      for (let r = 1; r <= rounds; r++) {
        for (const p of providers) {
          const sofar = turn.messages.filter((m) => m.kind !== 'error');
          const msgs = base(p);
          if (sofar.length) {
            const transcript = sofar.map((m) => `${quote(m)}`).join('\n\n');
            msgs.push({
              role: 'user',
              content:
                mode === 'relay'
                  ? `[릴레이] 앞선 AI들의 작업입니다.\n\n${transcript}\n\n위 결과를 검토해 사실 오류를 바로잡고 빠진 부분을 채워 더 나은 완성본을 작성하세요. 무엇을 고쳤는지 첫머리에 한두 줄로 밝히세요.`
                  : `[AI 간 대화] 지금까지의 대화입니다.\n\n${transcript}\n\n당신(${LABELS[p]}) 차례입니다. 다른 AI에게 직접 말하듯 의견을 내고, 질문이나 반론이 있으면 이름을 불러 제기하세요. 반복은 피하고 간결하게.`,
            });
          }
          await step(turn, emit, cfg, p, msgs, { round: r, kind: 'answer' }, signal);
        }
      }
    }

    // 종합 정리: 판정 AI가 전체 결과를 하나로 통합
    if (synthesize && mode !== 'single') {
      const j = LABELS[judge] ? judge : providers[0];
      const finals = latestPerProvider(turn.messages);
      if (finals.length) {
        const msgs = [
          ...historyFor(j, prior),
          {
            role: 'user',
            content:
              `사용자 질문:\n${userMessage}\n\n여러 AI의 최종 답변:\n\n${finals.map(quote).join('\n\n')}\n\n` +
              '공통된 결론, 서로 다른 지점(누가 맞는지 근거와 함께), 그리고 하나로 정리한 최종 답을 작성하세요.',
          },
        ];
        await step(turn, emit, cfg, j, msgs, { round: rounds + 1, kind: 'synthesis' }, signal);
      }
    }
  }
}

function latestPerProvider(messages) {
  const map = new Map();
  for (const m of messages) if (m.kind !== 'error') map.set(m.provider, m);
  return [...map.values()];
}

// ---------- 메모리 자동 추출 ----------
function parseJSONList(text) {
  const m = text.match(/\[[\s\S]*\]/);
  if (!m) return [];
  try {
    const arr = JSON.parse(m[0]);
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function pickMemoryProvider(cfg) {
  const order = [cfg.memoryProvider, 'anthropic', 'openai', 'gemini'];
  return order.find((p) => cfg.providers[p]?.apiKey);
}

async function extractMemory(cfg, prior, userMessage, signal) {
  const p = pickMemoryProvider(cfg);
  if (!p) return [];
  const existing = store
    .listMemory()
    .map((m) => `- ${m.text}`)
    .join('\n');
  const recent = prior
    .slice(-3)
    .map((t) => `사용자: ${t.userMessage}`)
    .join('\n');
  const prompt =
    '아래는 사용자가 보낸 메시지입니다. 앞으로의 대화에서 계속 기억해 두면 좋을 "사용자에 대한 지속적인 정보"' +
    '(이름·직업·선호·목표·진행 중인 프로젝트·명시적 요청 등)만 추출하세요. 일회성 질문 내용, 이미 기억된 정보, 추측은 제외합니다.\n\n' +
    `[이미 기억된 정보]\n${existing || '(없음)'}\n\n[최근 메시지]\n${recent}\n사용자: ${userMessage}\n\n` +
    '새로 기억할 항목을 한국어 짧은 문장의 JSON 문자열 배열로만 출력하세요. 없으면 [] 만 출력하세요.';
  const { text } = await getAdapter(p).chat(cfg.providers[p], {
    system: '당신은 대화에서 장기 기억 항목을 추출하는 도우미입니다. JSON 배열만 출력합니다.',
    messages: [{ role: 'user', content: prompt }],
    maxTokens: 4096,
    signal,
  });
  return store.addMemories(parseJSONList(text).slice(0, 10), `auto:${p}`);
}

// 다른 AI 서비스에서 내보낸 메모리/텍스트를 정리해 가져오기
async function importMemoryWithAI(rawText, source) {
  const cfg = store.getConfig();
  const p = pickMemoryProvider(cfg);
  if (!p) throw new Error('AI 정리 가져오기에는 API 키가 하나 이상 필요합니다.');
  const { text } = await getAdapter(p).chat(cfg.providers[p], {
    system: '당신은 다른 AI 서비스의 메모리 내보내기 자료를 정리하는 도우미입니다. JSON 배열만 출력합니다.',
    messages: [
      {
        role: 'user',
        content:
          `다음은 ${source}에서 가져온 사용자 메모리/정보입니다. 사용자에 대한 지속적인 사실과 선호만 골라 ` +
          `중복 없이 한 항목당 한 문장으로 정리해 JSON 문자열 배열로만 출력하세요.\n\n${rawText.slice(0, 60000)}`,
      },
    ],
    maxTokens: 16000,
  });
  return store.addMemories(parseJSONList(text), `import:${source}`);
}

module.exports = { MODES, runTurn, importMemoryWithAI, historyFor, buildSystem };
