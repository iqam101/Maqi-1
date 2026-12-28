// Shared app state and a minimal event bus so views stay independent.

export const state = {
  settings: null,     // settings from the main process (never contains API keys)
  app: null,          // version, hardware, data folder
  view: 'chat',
  chats: [],          // sidebar list
  chatId: null,       // open chat (null = new, unsaved chat)
  workspace: '',      // connected project folder
  mode: 'chat',       // 'chat' | 'agent'
  local: null,        // local models status (engine, installed, catalog)
  running: new Set(), // chat ids with a turn in progress
  update: null,       // last update check result
};

const listeners = new Map();

export function on(event, fn) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(fn);
  return () => listeners.get(event).delete(fn);
}

export function emit(event, data) {
  for (const fn of listeners.get(event) || []) {
    try { fn(data); } catch (err) { console.error(`[${event}]`, err); }
  }
}

export const call = (name, ...args) => window.maqi.call(name, ...args);
export const listen = (channel, fn) => window.maqi.on(channel, fn);

/** Saves one setting and refreshes the shared copy. */
export async function setSetting(key, value) {
  state.settings = await call('settings.set', key, value);
  emit('settings', state.settings);
  return state.settings;
}

export function selectedModel() {
  const sel = state.settings ? state.settings.selected : null;
  if (!sel || !sel.model) return null;
  if (sel.providerId === 'local') {
    const installed = state.local ? state.local.installed.find((m) => m.file === sel.model) : null;
    return { providerId: 'local', model: sel.model, label: installed ? installed.name : sel.model.replace(/\.gguf$/i, ''), where: 'Local', missing: state.local ? !installed : false };
  }
  const provider = state.settings.providers.find((p) => p.id === sel.providerId);
  return { providerId: sel.providerId, model: sel.model, label: sel.model, where: provider ? provider.name : 'Online', missing: !provider };
}
