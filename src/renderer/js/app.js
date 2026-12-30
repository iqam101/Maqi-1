// Maqi 1 - window start-up: loads settings, builds the sidebar and switches views.
import { h, icon, clear } from './dom.js';
import { state, call, on, emit, listen } from './state.js';
import { toast, confirm } from './ui.js';
import { goto, refreshLocal } from './actions.js';
import { mountModelPicker } from './modelPicker.js';
import * as chatView from './views/chat.js';
import * as filesView from './views/files.js';
import * as previewView from './views/preview.js';
import * as modelsView from './views/models.js';
import * as settingsView from './views/settings.js';
import { openCloneDialog } from './github.js';
import { initEdited } from './edited.js';

const VIEWS = { chat: chatView, files: filesView, preview: previewView, models: modelsView, settings: settingsView };
const NAV = [
  ['chat', 'Chat', 'chat'],
  ['files', 'Files', 'folder'],
  ['preview', 'Preview', 'play'],
  ['models', 'Models', 'cpu'],
  ['settings', 'Settings', 'settings'],
];
const els = { nav: {} };

// ---- appearance ---------------------------------------------------------------------------
let lastTitlebar = '';

function applyAppearance() {
  const a = state.settings.appearance;
  const root = document.documentElement;
  root.dataset.theme = a.theme || 'matrix';
  root.dataset.mode = settingsView.effectiveMode(a.mode);
  root.style.setProperty('--fs', `${Math.min(20, Math.max(11, Number(a.fontSize) || 14))}px`);
  // Keep the Windows minimise / maximise / close buttons in the theme's colours.
  const css = getComputedStyle(root);
  const colors = { color: css.getPropertyValue('--bg-2').trim(), symbolColor: css.getPropertyValue('--text-dim').trim() };
  const key = colors.color + colors.symbolColor;
  if (colors.color && key !== lastTitlebar) { lastTitlebar = key; call('app.titlebar', colors).catch(() => {}); }
}

// ---- sidebar ------------------------------------------------------------------------------
function renderChats() {
  clear(els.chats);
  if (!state.chats.length) { els.chats.append(h('div', { class: 'empty' }, 'Your conversations appear here.')); return; }
  for (const c of state.chats) {
    const active = c.id === state.chatId && state.view === 'chat';
    const del = h('button', { class: 'btn ghost icon small', title: 'Delete this chat', onclick: async (e) => {
      e.stopPropagation();
      if (!(await confirm({ title: 'Delete this chat?', message: `"${c.title || 'New chat'}" will be removed. Files in your project are not affected.`, okLabel: 'Delete', danger: true }))) return;
      try {
        state.chats = await call('chats.remove', c.id);
        state.running.delete(c.id);
        if (state.chatId === c.id) chatView.newChat(); else renderChats();
      } catch (err) { toast(err.message, 'error'); }
    } }, icon('trash', 13));
    els.chats.append(h('div', { class: `chat-item ${active ? 'active' : ''}`, title: c.title || 'New chat', onclick: async () => { await chatView.openChat(c.id); goto('chat'); } },
      state.running.has(c.id) ? h('span', { class: 'live' }) : null,
      h('span', { class: 'title' }, c.title || 'New chat'),
      del));
  }
}

function renderFoot() {
  clear(els.foot);
  const local = state.local;
  let dot = 'dot';
  let text = 'Checking this PC…';
  if (local) {
    const e = local.engine;
    if (e.state === 'ready') { dot = 'dot on'; text = `Running ${String(e.model || '').replace(/\.gguf$/i, '')}`; }
    else if (e.state === 'starting') { dot = 'dot busy'; text = 'Loading model…'; }
    else if (e.installing) { dot = 'dot busy'; text = 'Installing local engine…'; }
    else if (e.state === 'error') { dot = 'dot bad'; text = 'Local engine problem'; }
    else if (e.installed) text = `Local engine ready · ${local.installed.length} model${local.installed.length === 1 ? '' : 's'}`;
    else text = 'Local engine not installed';
  }
  els.foot.append(h('div', { class: 'line', title: text }, h('span', { class: dot }), h('span', { class: 'truncate' }, text)));
  const u = state.update;
  if (u && (u.status === 'available' || u.status === 'manual')) {
    els.foot.append(h('div', { class: 'line' }, icon('download', 13), h('button', { onclick: () => goto('settings', { section: 'updates' }) }, `Update to ${u.latest}`)));
  } else {
    els.foot.append(h('div', { class: 'line faint' }, `Version ${state.app.version}`));
  }
  if (els.nav.settings) {
    const old = els.nav.settings.querySelector('.badge');
    if (old) old.remove();
    if (u && (u.status === 'available' || u.status === 'manual')) els.nav.settings.append(h('span', { class: 'badge', title: 'An update is available' }));
  }
}

function buildSidebar() {
  const side = document.getElementById('sidebar');
  els.chats = h('div', { class: 'chat-list' });
  els.foot = h('div', { class: 'side-foot' });
  side.append(h('button', { class: 'btn primary new-chat', dataset: { nav: 'new' }, title: 'Start a new chat (Ctrl+N)', onclick: () => { chatView.newChat(); goto('chat'); } }, icon('plus'), 'New chat'));
  for (const [id, label, ico] of NAV) {
    els.nav[id] = h('button', { class: 'nav-item', dataset: { nav: id }, onclick: () => goto(id) }, icon(ico), label);
    side.append(els.nav[id]);
  }
  // Not a screen of its own: opens the "clone a repository" window from anywhere.
  side.append(h('button', { class: 'nav-item', dataset: { nav: 'github' }, title: 'Clone a GitHub repository to this PC and open it', onclick: () => openCloneDialog() }, icon('branch'), 'GitHub'));
  side.append(h('div', { class: 'side-label' }, 'Recent chats'), els.chats, els.foot);
}

// ---- views --------------------------------------------------------------------------------
function switchView(view, detail) {
  if (!VIEWS[view]) return;
  const previous = state.view;
  state.view = view;
  for (const id of Object.keys(VIEWS)) {
    document.getElementById(`view-${id}`).hidden = id !== view;
    els.nav[id].classList.toggle('active', id === view);
  }
  if (previous !== view && VIEWS[previous]) VIEWS[previous].hide();
  VIEWS[view].show(detail);
  renderChats();
}

function fatal(err) {
  console.error(err);
  const views = document.getElementById('views');
  clear(views).append(h('div', { class: 'empty-state' }, icon('alert', 34), h('h2', null, 'Maqi 1 could not start'),
    h('p', { class: 'selectable' }, err && err.message ? err.message : String(err)),
    h('button', { class: 'btn', onclick: () => location.reload() }, 'Try again')));
}

async function boot() {
  [state.settings, state.app, state.chats] = await Promise.all([call('settings.get'), call('app.info'), call('chats.list')]);
  applyAppearance();

  if (state.settings.lastWorkspace) {
    try {
      state.workspace = await call('ws.open', state.settings.lastWorkspace);
      state.mode = 'agent';
    } catch { state.workspace = ''; } // the folder was moved or deleted
  }

  buildSidebar();
  mountModelPicker(document.getElementById('titlebar-center'));
  for (const [id, view] of Object.entries(VIEWS)) view.mount(document.getElementById(`view-${id}`));
  initEdited();

  on('navigate', ({ view, detail }) => switchView(view, detail));
  on('chats', renderChats);
  on('local', renderFoot);
  on('update', renderFoot);
  on('settings', applyAppearance);
  listen('settings:changed', (next) => { state.settings = next; });
  listen('engine:status', () => { if (!state.local) refreshLocal(); });
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', applyAppearance);

  document.addEventListener('keydown', (e) => {
    if (!e.ctrlKey || e.altKey || e.shiftKey) return;
    if (e.key === 'n') { e.preventDefault(); chatView.newChat(); goto('chat'); }
    else if (e.key === ',') { e.preventDefault(); goto('settings'); }
  });

  switchView('chat');
  renderFoot();
  document.documentElement.dataset.ready = '1';

  // Slower checks run after the window is already usable.
  refreshLocal();
  if (state.settings.updates.checkOnStart) setTimeout(() => settingsView.checkForUpdates(true), 2500);
}

window.addEventListener('error', (e) => console.error('window error:', e.message));
window.addEventListener('unhandledrejection', (e) => console.error('unhandled rejection:', e.reason && e.reason.message ? e.reason.message : String(e.reason)));

boot().catch(fatal);
