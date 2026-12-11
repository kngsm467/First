// 로컬 JSON 파일 저장소 (설정 · 공유 메모리 · 대화 기록)
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DATA_DIR = process.env.MULTI_AI_DATA_DIR || path.join(__dirname, '..', 'data');
const CONV_DIR = path.join(DATA_DIR, 'conversations');
fs.mkdirSync(CONV_DIR, { recursive: true });

const id = () => crypto.randomUUID();

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJSON(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---------- 설정 ----------
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

const DEFAULT_CONFIG = {
  providers: {
    openai: { apiKey: '', model: 'gpt-6.1-terra', baseUrl: 'https://api.openai.com/v1', instructions: '' },
    anthropic: { apiKey: '', model: 'claude-sonnet-5-5', baseUrl: 'https://api.anthropic.com/v1', instructions: '' },
    gemini: { apiKey: '', model: 'gemini-3.8-flash', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', instructions: '' },
  },
  globalInstructions: '',
  autoMemory: true,
  memoryProvider: 'anthropic',
  maxTokens: 16000,
};

const ENV_KEYS = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY' };

function getConfig() {
  const saved = readJSON(CONFIG_FILE, {});
  const cfg = { ...DEFAULT_CONFIG, ...saved, providers: {} };
  for (const p of Object.keys(DEFAULT_CONFIG.providers)) {
    cfg.providers[p] = { ...DEFAULT_CONFIG.providers[p], ...(saved.providers?.[p] || {}) };
    if (!cfg.providers[p].apiKey && process.env[ENV_KEYS[p]]) cfg.providers[p].apiKey = process.env[ENV_KEYS[p]];
  }
  return cfg;
}

function saveConfig(patch) {
  const cur = readJSON(CONFIG_FILE, {});
  const next = { ...cur, ...patch, providers: { ...(cur.providers || {}) } };
  for (const [p, v] of Object.entries(patch.providers || {})) {
    const merged = { ...(cur.providers?.[p] || {}), ...v };
    // 빈 문자열 키가 오면 기존 키 유지 (화면에는 마스킹된 값만 보여주므로)
    if (v.apiKey === undefined || v.apiKey === null) merged.apiKey = cur.providers?.[p]?.apiKey || '';
    next.providers[p] = merged;
  }
  writeJSON(CONFIG_FILE, next);
  return getConfig();
}

function publicConfig() {
  const cfg = getConfig();
  const out = JSON.parse(JSON.stringify(cfg));
  delete out.google; // Google 토큰·비밀번호는 화면에 내보내지 않음 (server.js 에서 공개용 요약만 붙임)
  for (const p of Object.keys(out.providers)) {
    const k = out.providers[p].apiKey;
    out.providers[p].hasKey = Boolean(k);
    out.providers[p].apiKey = k ? `${k.slice(0, 4)}…${k.slice(-4)}` : '';
  }
  return out;
}

// ---------- 공유 메모리 ----------
const MEMORY_FILE = path.join(DATA_DIR, 'memory.json');

const listMemory = () => readJSON(MEMORY_FILE, []);

const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();

function addMemories(texts, source = 'manual') {
  const mem = listMemory();
  const seen = new Set(mem.map((m) => norm(m.text)));
  const added = [];
  for (const raw of texts) {
    const text = String(raw || '').trim();
    if (!text || seen.has(norm(text))) continue;
    seen.add(norm(text));
    const m = { id: id(), text, source, enabled: true, createdAt: new Date().toISOString() };
    mem.push(m);
    added.push(m);
  }
  writeJSON(MEMORY_FILE, mem);
  return added;
}

function updateMemory(memId, patch) {
  const mem = listMemory();
  const m = mem.find((x) => x.id === memId);
  if (!m) return null;
  if (typeof patch.text === 'string') m.text = patch.text.trim();
  if (typeof patch.enabled === 'boolean') m.enabled = patch.enabled;
  m.updatedAt = new Date().toISOString();
  writeJSON(MEMORY_FILE, mem);
  return m;
}

function deleteMemory(memId) {
  const mem = listMemory();
  const next = mem.filter((x) => x.id !== memId);
  writeJSON(MEMORY_FILE, next);
  return next.length !== mem.length;
}

// ---------- 대화 ----------
const convFile = (cid) => path.join(CONV_DIR, `${cid.replace(/[^a-zA-Z0-9-]/g, '')}.json`);

function listConversations() {
  return fs
    .readdirSync(CONV_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJSON(path.join(CONV_DIR, f), null))
    .filter(Boolean)
    .map(({ id: cid, title, createdAt, updatedAt, turns }) => ({ id: cid, title, createdAt, updatedAt, turns: turns.length }))
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

const getConversation = (cid) => readJSON(convFile(cid), null);

function createConversation(title = '새 대화') {
  const now = new Date().toISOString();
  const conv = { id: id(), title, createdAt: now, updatedAt: now, turns: [] };
  writeJSON(convFile(conv.id), conv);
  return conv;
}

function saveConversation(conv) {
  conv.updatedAt = new Date().toISOString();
  writeJSON(convFile(conv.id), conv);
}

function deleteConversation(cid) {
  try {
    fs.unlinkSync(convFile(cid));
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  id,
  getConfig,
  saveConfig,
  publicConfig,
  listMemory,
  addMemories,
  updateMemory,
  deleteMemory,
  listConversations,
  getConversation,
  createConversation,
  saveConversation,
  deleteConversation,
};
