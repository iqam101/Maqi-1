'use strict';
// Settings + secrets. Settings are plain JSON; API keys live in a separate
// file and are encrypted with the codec main.js passes in (Windows DPAPI via
// Electron safeStorage). The renderer never receives a key, only "is set".
const fs = require('fs');
const paths = require('./paths');
const { PRESETS } = require('./services/providers/presets');

const DEFAULTS = {
  appearance: { theme: 'matrix', mode: 'dark', fontSize: 14, rain: true, compact: false },
  general: { hardwareAcceleration: true },
  chat: { systemPrompt: '', temperature: 0.4, maxTokens: 0 },
  local: { modelsDir: '', contextSize: 0, threads: 0, engineVariant: 'cpu', idleUnloadMinutes: 15, toolMode: 'text' },
  agent: { approveCommands: 'ask', approveEdits: 'auto', maxSteps: 25 },
  updates: { repo: 'Iqam101/Maqi-1', checkOnStart: true },
  github: { login: '', name: '', id: 0, cloneDir: '' },
  providers: [],
  selected: { providerId: 'local', model: '' },
  lastWorkspace: '',
  recentWorkspaces: [],
  ui: { filesPanel: true },
};

let settings = null;
let secrets = {};
let codec = { encrypt: (s) => 'plain:' + s, decrypt: (s) => s.replace(/^plain:/, '') };
let saveTimer = null;
const listeners = new Set();

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function merge(base, over) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  if (!isObj(over)) return out;
  for (const k of Object.keys(over)) {
    out[k] = isObj(base[k]) && isObj(over[k]) ? merge(base[k], over[k]) : over[k];
  }
  return out;
}

// Presets are refreshed from code on every start (so a fixed URL ships with an
// update) while the user's own fields - models, enabled, effort - are kept.
function mergeProviders(saved) {
  const byId = new Map((Array.isArray(saved) ? saved : []).map((p) => [p.id, p]));
  const out = PRESETS.map((preset) => {
    const mine = byId.get(preset.id) || {};
    byId.delete(preset.id);
    return {
      ...preset,
      baseUrl: mine.baseUrl || preset.baseUrl,
      models: Array.isArray(mine.models) && mine.models.length ? mine.models : preset.models,
      toolMode: mine.toolMode || 'auto',
      effort: mine.effort || 'default',
      builtin: true,
    };
  });
  for (const custom of byId.values()) out.push({ type: 'openai', models: [], toolMode: 'auto', needsKey: true, ...custom, builtin: false });
  return out;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function init(secretCodec) {
  if (secretCodec) codec = secretCodec;
  const saved = readJson(paths.settingsFile, {});
  settings = merge(DEFAULTS, saved);
  settings.providers = mergeProviders(saved.providers);
  secrets = readJson(paths.secretsFile, {});
}

function writeAtomic(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function flush() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (settings) writeAtomic(paths.settingsFile, JSON.stringify(settings, null, 2));
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 250);
}

function get() { return settings; }

/** Set a value by dotted path, e.g. set('appearance.theme', 'matrix'). */
function set(keyPath, value) {
  const parts = String(keyPath).split('.');
  if (!(parts[0] in DEFAULTS)) throw new Error(`Unknown setting: ${keyPath}`);
  let node = settings;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isObj(node[parts[i]])) node[parts[i]] = {};
    node = node[parts[i]];
  }
  node[parts[parts.length - 1]] = value;
  scheduleSave();
  for (const fn of listeners) fn(keyPath, value);
  return settings;
}

function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

// ---- providers -------------------------------------------------------------

function provider(id) { return settings.providers.find((p) => p.id === id) || null; }

function saveProvider(patch) {
  const existing = provider(patch.id);
  if (existing) Object.assign(existing, patch);
  else settings.providers.push({ type: 'openai', models: [], toolMode: 'auto', needsKey: true, builtin: false, ...patch });
  scheduleSave();
  for (const fn of listeners) fn('providers', settings.providers);
  return provider(patch.id);
}

function removeProvider(id) {
  const p = provider(id);
  if (!p || p.builtin) throw new Error('Only custom providers can be removed.');
  settings.providers = settings.providers.filter((x) => x.id !== id);
  setSecret(id, '');
  scheduleSave();
  for (const fn of listeners) fn('providers', settings.providers);
}

// ---- secrets ---------------------------------------------------------------

function setSecret(id, value) {
  if (value) secrets[id] = codec.encrypt(String(value).trim());
  else delete secrets[id];
  writeAtomic(paths.secretsFile, JSON.stringify(secrets, null, 2));
}

function getSecret(id) {
  if (!secrets[id]) return '';
  try { return codec.decrypt(secrets[id]); } catch { return ''; }
}

function hasSecret(id) { return Boolean(secrets[id]); }

/** What the renderer is allowed to see. */
function publicView() {
  const keys = {};
  for (const p of settings.providers) keys[p.id] = hasSecret(p.id);
  keys.huggingface = hasSecret('huggingface');
  keys.github = hasSecret('github');
  return { ...settings, keys };
}

module.exports = { DEFAULTS, init, get, set, flush, onChange, provider, saveProvider, removeProvider, setSecret, getSecret, hasSecret, publicView };
