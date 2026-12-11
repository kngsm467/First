// Multi-AI Hub 프런트엔드 (프레임워크 없음)
const $ = (s) => document.querySelector(s);
const PROVIDERS = ['openai', 'anthropic', 'gemini'];
const COLORS = { openai: 'var(--openai)', anthropic: 'var(--anthropic)', gemini: 'var(--gemini)' };
const MODE_NAMES = { single: '단일', parallel: '동시', debate: '토론', relay: '릴레이', discussion: 'AI끼리 대화' };

const state = { config: null, labels: {}, convId: null, sending: false, abort: null, selected: new Set(['anthropic']) };

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: { 'content-type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---------- 간단한 마크다운 렌더러 (HTML 이스케이프 후 변환) ----------
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function md(src) {
  const blocks = [];
  let s = esc(src).replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) => {
    blocks.push(`<pre><code>${code}</code></pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  s = s
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/^#{1,6} (.+)$/gm, '<b>$1</b>')
    .replace(/^\s*[-*] (.+)$/gm, '• $1')
    .replace(/\n/g, '<br>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[i]);
}

// ---------- 화면: AI 선택 ----------
function renderProviderPick() {
  const box = $('#providerPick');
  box.innerHTML = '';
  for (const p of PROVIDERS) {
    const on = state.selected.has(p);
    const has = state.config?.providers[p]?.hasKey;
    const l = document.createElement('label');
    l.className = on ? 'checked' : '';
    if (on) l.style.background = COLORS[p];
    l.title = has ? state.config.providers[p].model : 'API 키 미설정';
    l.innerHTML = `<input type="checkbox" ${on ? 'checked' : ''}>${state.labels[p] || p}${has ? '' : ' ⚠'}`;
    l.onclick = (e) => {
      e.preventDefault();
      if ($('#mode').value === 'single') state.selected = new Set([p]);
      else if (on && state.selected.size > 1) state.selected.delete(p);
      else state.selected.add(p);
      renderProviderPick();
    };
    box.appendChild(l);
  }
  const judge = $('#judge');
  const cur = judge.value;
  judge.innerHTML = PROVIDERS.map((p) => `<option value="${p}">${state.labels[p]}가 정리</option>`).join('');
  judge.value = cur || 'anthropic';
}

function syncModeUI() {
  const mode = $('#mode').value;
  if (mode === 'single' && state.selected.size > 1) state.selected = new Set([[...state.selected][0]]);
  $('#roundsWrap').style.display = ['debate', 'relay', 'discussion'].includes(mode) ? '' : 'none';
  $('#synthWrap').style.display = mode === 'single' ? 'none' : '';
  renderProviderPick();
}

function renderKeyStatus() {
  $('#keyStatus').innerHTML = PROVIDERS.map((p) => {
    const c = state.config.providers[p];
    return `<span class="dot ${c.hasKey ? 'on' : ''}" style="${c.hasKey ? `background:${COLORS[p]}` : ''}" title="${esc(c.model)}">${state.labels[p]} ${c.hasKey ? '연결됨' : '미연결'}</span>`;
  }).join('');
}

// ---------- 대화 목록 ----------
async function loadConvList() {
  const list = await api('/api/conversations');
  const ul = $('#convList');
  ul.innerHTML = '';
  for (const c of list) {
    const li = document.createElement('li');
    li.className = c.id === state.convId ? 'active' : '';
    li.innerHTML = `<span title="${esc(c.title)}">${esc(c.title)}</span><button title="삭제">✕</button>`;
    li.onclick = () => openConv(c.id);
    li.querySelector('button').onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`"${c.title}" 대화를 삭제할까요?`)) return;
      await api(`/api/conversations/${c.id}`, { method: 'DELETE' });
      if (state.convId === c.id) newConv();
      loadConvList();
    };
    ul.appendChild(li);
  }
}

function newConv() {
  state.convId = null;
  $('#convTitle').textContent = '새 대화';
  $('#chat').innerHTML = `<div class="empty">
    <h2>GPT · Claude · Gemini</h2>
    <p>아래에서 <b>모드</b>와 <b>AI</b>를 고르세요.<br>
    단일: 원하는 AI로 바꿔가며 대화 · 동시: 세 AI가 한 번에 답변<br>
    토론/릴레이/AI끼리 대화: AI들이 서로의 답을 읽고 상호작용<br>
    모든 AI는 <b>공유 메모리</b>와 이전 대화 내용을 함께 기억합니다.</p></div>`;
  loadConvList();
}

async function openConv(id) {
  const conv = await api(`/api/conversations/${id}`);
  state.convId = conv.id;
  $('#convTitle').textContent = conv.title;
  $('#chat').innerHTML = '';
  for (const t of conv.turns) {
    const view = addTurn(t);
    for (const m of t.messages) view.put(m);
  }
  scrollDown();
  loadConvList();
  $('#sidebar').classList.remove('open');
}

// ---------- 턴/카드 렌더링 ----------
function addTurn(turn) {
  const chat = $('#chat');
  chat.querySelector('.empty')?.remove();
  const el = document.createElement('div');
  el.className = 'turn';
  const seq = ['relay', 'discussion'].includes(turn.mode);
  el.innerHTML = `<div class="user-msg"></div><div class="turn-meta">${MODE_NAMES[turn.mode] || turn.mode} · ${turn.providers.map((p) => state.labels[p]).join(', ')}${turn.rounds > 1 && turn.mode !== 'single' && turn.mode !== 'parallel' ? ` · ${turn.rounds}라운드` : ''}</div>`;
  el.querySelector('.user-msg').textContent = turn.userMessage;
  if (turn.id) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = '📓 이 질문 저장';
    b.title = '이 질문과 모든 AI 답변을 Gemini Notebook 소스로 저장';
    b.onclick = () => saveToNotebook(b, { type: 'turn', conversationId: state.convId, turnId: turn.id });
    el.querySelector('.turn-meta').appendChild(b);
  }
  chat.appendChild(el);
  const groups = {};
  const group = (round, kind) => {
    const key = kind === 'synthesis' ? 'synth' : `r${round}`;
    if (groups[key]) return groups[key];
    const multi = turn.mode !== 'single' && turn.mode !== 'parallel';
    if (kind === 'synthesis' || multi) {
      const lab = document.createElement('div');
      lab.className = 'round-label';
      lab.textContent = kind === 'synthesis' ? '■ 종합 정리' : `■ ${round}라운드`;
      el.appendChild(lab);
    }
    const g = document.createElement('div');
    g.className = `cards${seq || kind === 'synthesis' ? ' seq' : ''}`;
    el.appendChild(g);
    return (groups[key] = g);
  };
  const pending = {};
  return {
    el,
    pending(p, round, kind) {
      const c = card({ provider: p, kind: 'pending', content: '응답 생성 중…' }, turn);
      c.classList.add('pending');
      group(round, kind).appendChild(c);
      pending[`${p}:${round}:${kind}`] = c;
    },
    put(m) {
      const phase = m.kind === 'error' ? m.phase || 'answer' : m.kind;
      const key = `${m.provider}:${m.round}:${phase}`;
      const c = card(m, turn);
      if (pending[key]) {
        pending[key].replaceWith(c);
        delete pending[key];
      } else group(m.round, phase).appendChild(c);
    },
    note(text) {
      const n = document.createElement('div');
      n.className = 'notice';
      n.textContent = text;
      el.appendChild(n);
    },
  };
}

function card(m, turn) {
  const c = document.createElement('div');
  c.className = `card ${m.provider} ${m.kind || ''}`;
  const name = state.labels[m.provider] + (m.kind === 'synthesis' ? ' · 종합' : '');
  const tok = m.usage && (m.usage.input || m.usage.output) ? `토큰 ${fmt(m.usage.input)}→${fmt(m.usage.output)}` : '';
  const meta = [m.model, m.ms ? `${(m.ms / 1000).toFixed(1)}초` : '', tok].filter(Boolean).join(' · ');
  const tools = m.kind === 'pending' ? '' : `<button type="button" class="copy">복사</button>${m.kind === 'error' ? '' : '<button type="button" class="nb" title="이 답변을 Gemini Notebook 소스로 저장">📓 저장</button>'}`;
  c.innerHTML = `<div class="card-head"><b>${esc(name)}</b><span>${esc(meta)}</span>${tools}</div><div class="body"></div>`;
  c.querySelector('.body').innerHTML =
    (m.kind === 'error' ? `⚠ ${esc(m.content)}` : md(m.content)) +
    (m.truncated ? '<p class="trunc">⚠ 출력 한도에 걸려 답변이 중간에 잘렸습니다. 설정에서 "최대 출력 토큰"을 늘려 주세요.</p>' : '');
  const btn = c.querySelector('.copy');
  if (btn) btn.onclick = () => navigator.clipboard.writeText(m.content).then(() => (btn.textContent = '복사됨'));
  const nbBtn = c.querySelector('.nb');
  if (nbBtn) {
    const q = turn?.userMessage ? ` — ${turn.userMessage.slice(0, 50)}` : '';
    nbBtn.onclick = () => saveToNotebook(nbBtn, { type: 'text', title: `${name} 답변${q}`, content: turn?.userMessage ? `## 질문\n\n${turn.userMessage}\n\n## ${name} 답변 (${m.model || ''})\n\n${m.content}` : m.content });
  }
  return c;
}

const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n ?? '?'));
const scrollDown = () => ($('#chat').scrollTop = $('#chat').scrollHeight);

// ---------- 전송 (NDJSON 스트림 수신) ----------
async function send(e) {
  e?.preventDefault();
  if (state.sending) {
    state.abort?.abort();
    return;
  }
  const message = $('#input').value.trim();
  if (!message) return;
  const mode = $('#mode').value;
  const providers = PROVIDERS.filter((p) => state.selected.has(p));
  const missing = providers.filter((p) => !state.config.providers[p].hasKey);
  if (missing.length && !confirm(`${missing.map((p) => state.labels[p]).join(', ')} API 키가 없습니다. 그래도 보낼까요? (해당 AI는 오류로 표시)`)) return;

  state.sending = true;
  state.abort = new AbortController();
  $('#sendBtn').textContent = '중지';
  $('#sendBtn').classList.add('stop');
  $('#input').value = '';
  let view = null;
  try {
    const res = await fetch('/api/chat', {
      signal: state.abort.signal,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        conversationId: state.convId,
        message,
        mode,
        providers,
        rounds: Number($('#rounds').value),
        synthesize: $('#synthesize').checked,
        judge: $('#judge').value,
      }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const ev = JSON.parse(line);
        if (ev.type === 'conversation') {
          state.convId = ev.id;
          $('#convTitle').textContent = ev.title;
        } else if (ev.type === 'turn') {
          view = addTurn(ev.turn);
          $('#convTitle').textContent = ev.title;
          loadConvList();
        }
        else if (ev.type === 'pending') view?.pending(ev.provider, ev.round, ev.kind);
        else if (ev.type === 'message') view?.put(ev.message);
        else if (ev.type === 'memory') {
          view?.note(`🧠 새로 기억함: ${ev.added.map((m) => m.text).join(' / ')}`);
          refreshMemCount();
        } else if (ev.type === 'memory_error') view?.note(`🧠 메모리 자동 저장 실패: ${ev.error}`);
        else if (ev.type === 'error') (view || addTurn({ userMessage: message, mode, providers, rounds: 1 })).note(`⚠ ${ev.error}`);
        else if (ev.type === 'cancelled') view?.note('⏹ 중지했습니다. 받은 답변까지만 저장됩니다.');
        else if (ev.type === 'done') $('#convTitle').textContent = ev.title;
        scrollDown();
      }
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      view?.el.querySelectorAll('.card.pending').forEach((c) => c.remove());
      view?.note('⏹ 중지했습니다. 진행 중이던 AI 호출은 취소되고, 받은 답변까지만 저장됩니다.');
      setTimeout(loadConvList, 600); // 서버가 중지된 턴을 저장한 뒤 목록 갱신
    } else {
      alert(err.message);
      if (!view) $('#input').value = message;
    }
  } finally {
    state.sending = false;
    state.abort = null;
    $('#sendBtn').textContent = '전송';
    $('#sendBtn').classList.remove('stop');
    loadConvList();
  }
}

// ---------- 설정 ----------
function renderSettings() {
  const box = $('#providerSettings');
  box.innerHTML = '';
  const guide = {
    openai: 'platform.openai.com → API keys',
    anthropic: 'console.anthropic.com → API Keys',
    gemini: 'aistudio.google.com → Get API key',
  };
  for (const p of PROVIDERS) {
    const c = state.config.providers[p];
    const d = document.createElement('div');
    d.className = 'prov-box';
    d.style.setProperty('--c', COLORS[p]);
    d.dataset.p = p;
    d.innerHTML = `
      <h3>${state.labels[p]} <small>${c.hasKey ? '✅ 연결됨' : '미연결'} · 키 발급: ${guide[p]}</small></h3>
      <div class="grid">
        <label>API 키 <input class="k" type="password" autocomplete="off" placeholder="${c.hasKey ? `저장됨 (${esc(c.apiKey)}) — 바꿀 때만 입력` : '키 입력'}"></label>
        <label>모델 <input class="m" list="models-${p}" value="${esc(c.model)}"><datalist id="models-${p}"></datalist></label>
      </div>
      ${p === 'gemini' ? `<label class="inline"><input type="checkbox" class="ws" ${c.webSearch ? 'checked' : ''}> Google 검색 연동 — 최신 정보를 검색해 답하고 출처 링크를 붙임 (검색 사용량만큼 추가 요금이 나올 수 있음)</label>` : ''}
      <label>${state.labels[p]} 전용 지침 <textarea class="ins" rows="2">${esc(c.instructions || '')}</textarea></label>
      <details><summary>고급: API 주소</summary><input class="b" value="${esc(c.baseUrl)}" style="width:100%"></details>
      <div class="actions">
        <button type="button" class="load">모델 목록 불러오기</button>
        <button type="button" class="test">연결 테스트</button>
        ${c.hasKey ? '<button type="button" class="clear">키 삭제</button>' : ''}
        <span class="msg"></span>
      </div>`;
    const msg = d.querySelector('.msg');
    d.querySelector('.load').onclick = async () => {
      msg.textContent = '불러오는 중…';
      try {
        await saveSettings(false);
        const { models } = await api(`/api/models/${p}`);
        d.querySelector('datalist').innerHTML = models.map((m) => `<option value="${esc(m)}">`).join('');
        msg.textContent = `${models.length}개 모델 — 모델 칸을 클릭해 선택`;
      } catch (e) {
        msg.textContent = `⚠ ${e.message}`;
      }
    };
    d.querySelector('.test').onclick = async () => {
      msg.textContent = '테스트 중…';
      try {
        await saveSettings(false);
        const r = await api(`/api/test/${p}`, { method: 'POST' });
        msg.textContent = `✅ 응답: ${r.reply.slice(0, 40)}`;
      } catch (e) {
        msg.textContent = `⚠ ${e.message}`;
      }
    };
    const clear = d.querySelector('.clear');
    if (clear)
      clear.onclick = async () => {
        if (!confirm(`${state.labels[p]} 키를 삭제할까요?`)) return;
        await api('/api/config', { method: 'POST', body: { providers: { [p]: { clearKey: true } } } });
        await loadConfig();
        renderSettings();
      };
    box.appendChild(d);
  }
  $('#globalInstructions').value = state.config.globalInstructions || '';
  renderGoogle();
  $('#autoMemory').checked = !!state.config.autoMemory;
  $('#maxTokens').value = state.config.maxTokens || 16000;
  $('#memoryProvider').innerHTML = PROVIDERS.map((p) => `<option value="${p}">${state.labels[p]}</option>`).join('');
  $('#memoryProvider').value = state.config.memoryProvider || 'anthropic';
}

async function saveSettings(rerender = true) {
  const providers = {};
  for (const d of document.querySelectorAll('.prov-box[data-p]')) {
    providers[d.dataset.p] = {
      apiKey: d.querySelector('.k').value,
      model: d.querySelector('.m').value,
      baseUrl: d.querySelector('.b').value,
      instructions: d.querySelector('.ins').value,
      ...(d.querySelector('.ws') ? { webSearch: d.querySelector('.ws').checked } : {}),
    };
  }
  state.config = await api('/api/config', {
    method: 'POST',
    body: {
      providers,
      globalInstructions: $('#globalInstructions').value,
      autoMemory: $('#autoMemory').checked,
      memoryProvider: $('#memoryProvider').value,
      maxTokens: Number($('#maxTokens').value) || 16000,
      google: { clientId: $('#gClientId').value, clientSecret: $('#gClientSecret').value },
    },
  });
  for (const d of document.querySelectorAll('.prov-box .k')) d.value = '';
  renderKeyStatus();
  renderProviderPick();
  if (rerender) renderSettings();
}

async function loadConfig() {
  state.config = await api('/api/config');
  state.labels = state.config.labels;
  renderKeyStatus();
  renderProviderPick();
}

// ---------- 메모리 ----------
async function refreshMemCount() {
  const mem = await api('/api/memory');
  $('#memCount').textContent = `(${mem.filter((m) => m.enabled).length})`;
  return mem;
}

async function renderMemory() {
  const mem = await refreshMemCount();
  const ul = $('#memList');
  ul.innerHTML = mem.length ? '' : '<li class="hint">아직 기억된 내용이 없습니다.</li>';
  for (const m of mem.slice().reverse()) {
    const li = document.createElement('li');
    li.className = m.enabled ? '' : 'off';
    li.innerHTML = `<input type="checkbox" ${m.enabled ? 'checked' : ''} title="사용/중지"><input type="text"><small>${esc(m.source)}</small><button type="button" title="삭제">✕</button>`;
    const [chk, txt] = li.querySelectorAll('input');
    txt.value = m.text;
    chk.onchange = async () => {
      await api(`/api/memory/${m.id}`, { method: 'PUT', body: { enabled: chk.checked } });
      renderMemory();
    };
    txt.onchange = () => api(`/api/memory/${m.id}`, { method: 'PUT', body: { text: txt.value } });
    li.querySelector('button').onclick = async () => {
      await api(`/api/memory/${m.id}`, { method: 'DELETE' });
      renderMemory();
    };
    ul.appendChild(li);
  }
}

// ---------- 이벤트 연결 ----------
$('#composer').addEventListener('submit', send);
$('#input').addEventListener('keydown', (e) => {
  // 응답 생성 중 Enter는 중지가 아니라 무시 (중지는 버튼으로만)
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!state.sending) send(e);
  }
});
$('#mode').onchange = syncModeUI;
$('#newConv').onclick = newConv;
$('#toggleSide').onclick = () => $('#sidebar').classList.toggle('open');
$('#openSettings').onclick = () => {
  renderSettings();
  $('#settingsDlg').showModal();
};
$('#saveSettings').onclick = async (e) => {
  e.preventDefault();
  try {
    await saveSettings();
    $('#settingsDlg').close();
  } catch (err) {
    alert(err.message);
  }
};
$('#openMemory').onclick = async () => {
  await renderMemory();
  $('#memoryDlg').showModal();
};
$('#memAdd').onclick = async () => {
  const text = $('#memNew').value.trim();
  if (!text) return;
  await api('/api/memory', { method: 'POST', body: { text } });
  $('#memNew').value = '';
  renderMemory();
};
$('#importBtn').onclick = async () => {
  const btn = $('#importBtn');
  btn.disabled = true;
  btn.textContent = '가져오는 중…';
  try {
    const r = await api('/api/memory/import', {
      method: 'POST',
      body: { text: $('#importText').value, source: $('#importSource').value, useAI: $('#importAI').checked },
    });
    alert(`${r.added.length}개 항목을 가져왔습니다.`);
    $('#importText').value = '';
    renderMemory();
  } catch (e) {
    alert(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '가져오기';
  }
};
$('#exportBtn').onclick = async () => {
  const mem = await api('/api/memory/export');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(mem, null, 2)], { type: 'application/json' }));
  a.download = 'multi-ai-memory.json';
  a.click();
};

// ---------- Google 계정 · Gemini Notebook ----------
function renderGoogle() {
  const g = state.config.google || {};
  $('#gClientId').value = g.clientId || '';
  $('#gClientSecret').value = '';
  $('#gClientSecret').placeholder = g.hasClientSecret ? '저장됨 — 바꿀 때만 입력' : '';
  $('#googleStatus').textContent = g.connected ? '✅ 연결됨' : '미연결';
  $('#gDisconnect').style.display = g.connected ? '' : 'none';
  $('#gConnect').textContent = g.connected ? '다시 연결' : 'Google 계정 연결';
}

$('#gConnect').onclick = async () => {
  try {
    await saveSettings(false);
    const { url } = await api('/api/google/auth-url');
    $('#gMsg').textContent = '열린 창에서 Google 로그인을 마쳐 주세요…';
    if (!window.open(url, 'google-auth', 'width=520,height=680')) location.href = url;
  } catch (e) {
    $('#gMsg').textContent = `⚠ ${e.message}`;
  }
};
$('#gDisconnect').onclick = async () => {
  if (!confirm('Google 계정 연결을 해제할까요?')) return;
  state.config = await api('/api/google/disconnect', { method: 'POST' });
  renderGoogle();
};
window.addEventListener('message', async (e) => {
  if (e.origin !== location.origin || e.data?.type !== 'google-auth') return;
  await loadConfig();
  if ($('#settingsDlg').open) renderGoogle();
  $('#gMsg').textContent = e.data.ok ? '✅ 연결되었습니다.' : '⚠ 연결에 실패했습니다.';
});

const nbState = { id: localStorage.getItem('notebookId') || '' };
const nbMsg = (t) => ($('#nbNotice').textContent = t);

async function loadNotebooks() {
  const sel = $('#nbSelect');
  if (!state.config.google?.connected) {
    sel.innerHTML = '';
    nbMsg('⚙️ 계정 · 설정에서 먼저 Google 계정을 연결하세요.');
    return;
  }
  nbMsg('노트북 목록을 불러오는 중…');
  try {
    const list = await api('/api/notebook/notebooks');
    sel.innerHTML = list.length ? list.map((n) => `<option value="${esc(n.id)}">${esc(n.displayName)}</option>`).join('') : '<option value="">(노트북 없음 — 새로 만드세요)</option>';
    if (list.some((n) => n.id === nbState.id)) sel.value = nbState.id;
    else setNotebook(list[0]?.id || '');
    nbMsg('');
    loadSources();
  } catch (e) {
    nbMsg(`⚠ ${e.message}`);
  }
}

function setNotebook(id) {
  nbState.id = id;
  localStorage.setItem('notebookId', id);
}

async function loadSources() {
  const ul = $('#nbSources');
  ul.innerHTML = '';
  $('#nbCount').textContent = '';
  if (!nbState.id) return;
  try {
    const src = await api(`/api/notebook/notebooks/${nbState.id}/sources`);
    const st = { PROCESSING: '처리 중', ACTIVE: '사용 가능', FAILED: '실패' };
    $('#nbCount').textContent = `(${src.length})`;
    ul.innerHTML = src.length ? '' : '<li class="hint">아직 소스가 없습니다.</li>';
    for (const s of src.slice().reverse()) {
      const li = document.createElement('li');
      li.innerHTML = `<span></span><small>${st[s.state] || s.state || ''}</small>`;
      li.querySelector('span').textContent = s.displayName || s.originalUrl || s.name;
      if (s.state === 'FAILED' && s.error?.message) li.title = s.error.message;
      ul.appendChild(li);
    }
    // 처리 중인 소스가 있으면 잠시 뒤 상태 다시 확인
    if (src.some((s) => s.state === 'PROCESSING') && $('#notebookDlg').open) setTimeout(() => $('#notebookDlg').open && loadSources(), 4000);
  } catch (e) {
    nbMsg(`⚠ ${e.message}`);
  }
}

async function addSource(body, label) {
  if (!nbState.id) return nbMsg('노트북을 먼저 선택하거나 만드세요.');
  nbMsg(`${label} 보내는 중…`);
  try {
    await api(`/api/notebook/notebooks/${nbState.id}/sources`, { method: 'POST', body });
    nbMsg(`✅ ${label} 추가됨 (Google에서 처리하는 데 잠시 걸릴 수 있음)`);
    loadSources();
    return true;
  } catch (e) {
    nbMsg(`⚠ ${e.message}`);
  }
}

// 답변 카드 · 질문 단위 저장 버튼
async function saveToNotebook(btn, body) {
  if (!state.config.google?.connected || !nbState.id) {
    $('#openNotebook').click();
    return;
  }
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '저장 중…';
  try {
    await api(`/api/notebook/notebooks/${nbState.id}/sources`, { method: 'POST', body });
    btn.textContent = '📓 저장됨';
  } catch (e) {
    btn.textContent = old;
    btn.disabled = false;
    alert(e.message);
  }
}

$('#openNotebook').onclick = () => {
  $('#notebookDlg').showModal();
  loadNotebooks();
};
$('#nbRefresh').onclick = loadNotebooks;
$('#nbSelect').onchange = () => {
  setNotebook($('#nbSelect').value);
  loadSources();
};
$('#nbCreate').onclick = async () => {
  const name = prompt('새 노트북 이름', $('#convTitle').textContent || '새 노트북');
  if (!name) return;
  try {
    const n = await api('/api/notebook/notebooks', { method: 'POST', body: { displayName: name } });
    setNotebook(n.name.replace(/^notebooks\//, ''));
    loadNotebooks();
  } catch (e) {
    nbMsg(`⚠ ${e.message}`);
  }
};
$('#nbSendConv').onclick = () => {
  if (!state.convId) return nbMsg('보낼 대화가 없습니다. 대화를 먼저 열어 주세요.');
  addSource({ type: 'conversation', conversationId: state.convId }, `대화 "${$('#convTitle').textContent}"`);
};
$('#nbAddUrl').onclick = async () => {
  if (await addSource({ type: 'url', url: $('#nbUrl').value.trim() }, '웹 주소')) $('#nbUrl').value = '';
};
$('#nbAddText').onclick = async () => {
  if (await addSource({ type: 'text', title: $('#nbTextTitle').value || '메모', content: $('#nbText').value }, '텍스트')) {
    $('#nbText').value = '';
    $('#nbTextTitle').value = '';
  }
};
$('#nbFile').onchange = async () => {
  const f = $('#nbFile').files[0];
  $('#nbFile').value = '';
  if (!f || !nbState.id) return nbMsg(nbState.id ? '' : '노트북을 먼저 선택하세요.');
  if (f.size > 200 * 1024 * 1024) return nbMsg('⚠ 200MB 이하 파일만 올릴 수 있습니다.');
  nbMsg(`"${f.name}" 올리는 중…`);
  try {
    const res = await fetch(`/api/notebook/notebooks/${nbState.id}/upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent(f.name), 'x-file-type': f.type || 'application/octet-stream' },
      body: f,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    nbMsg(`✅ "${f.name}" 업로드됨 (처리 중)`);
    loadSources();
  } catch (e) {
    nbMsg(`⚠ ${e.message}`);
  }
};

(async () => {
  await loadConfig();
  syncModeUI();
  refreshMemCount();
  newConv();
  if (!PROVIDERS.some((p) => state.config.providers[p].hasKey)) $('#openSettings').click();
})();
