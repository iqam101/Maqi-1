// Chat view: the conversation, live streaming, tool steps, approvals and the
// "files changed" card with review / undo / keep / commit.
import { h, icon, clear, baseName, debounce } from '../dom.js';
import { state, call, on, emit, listen, selectedModel, setSetting } from '../state.js';
import { renderMarkdown } from '../markdown.js';
import { toast, toastError } from '../ui.js';
import { createTree } from '../tree.js';
import { fileRow, openReview, openHistory, undoChange, keepChange, commitChange } from '../changes.js';
import { startRain } from '../rain.js';
import { connectFolder, disconnectFolder, openFolder, goto } from '../actions.js';
import { openModelPicker } from '../modelPicker.js';
import { openCloneDialog } from '../github.js';
import { editedMarks } from '../edited.js';

const TOOL_ICONS = { list_dir: 'folder', read_file: 'eye', search_text: 'search', find_files: 'search', write_file: 'file', edit_file: 'edit', delete_file: 'trash', run_command: 'terminal', run_project: 'play' };
const STATE_LABEL = { kept: 'Kept', undone: 'Undone', committed: 'Committed' };

const els = {};
const nodes = new Map(); // message id -> element
const live = new Map();  // message id -> { content, reasoning } while streaming
const dirty = new Set();
let chat = null;         // open chat, or null for a new unsaved one
let openedPreview = false; // "run" was typed and the Preview screen was opened for it
let projectRun = { state: 'idle', root: '' }; // what the app is running for the user right now
let stopRain = null;
let tree = null;
let frame = 0;
let lastPaint = 0;

const isRunning = () => Boolean(chat && state.running.has(chat.id));

// ---- scrolling -------------------------------------------------------------------
const nearBottom = () => els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 140;
const toBottom = () => { els.messages.scrollTop = els.messages.scrollHeight; };

// ---- message elements -------------------------------------------------------------
function thinkingBlock(text, open) {
  const pre = h('pre', null, text || '');
  return h('details', { class: 'thinking', open, hidden: !text }, h('summary', null, 'Thinking'), pre);
}

function assistantNode(m) {
  const streaming = Boolean(m.streaming);
  const empty = !m.content && !m.reasoning && !m.notice && !m.error && !m.stopped && !streaming;
  if (empty) return h('div', { hidden: true }); // a turn that only called tools
  const md = h('div', { class: 'md', hidden: !m.content });
  if (m.content) md.innerHTML = renderMarkdown(m.content);
  return h('div', { class: 'msg assistant' },
    h('div', { class: 'avatar' }, 'M'),
    h('div', { class: 'body' },
      thinkingBlock(m.reasoning, streaming && !m.content),
      md,
      streaming ? h('span', { class: 'cursor-wrap' }, h('span', { class: 'cursor' })) : null,
      m.stopped ? h('div', { class: 'meta' }, m.interrupted ? 'Interrupted by your next message' : 'Stopped') : null,
      m.notice ? h('div', { class: 'notice' }, m.notice) : null,
      m.error ? h('div', { class: 'error' }, m.error) : null));
}

function toolNode(m) {
  const output = h('pre');
  const row = h('details', { class: `tool-row ${m.isError ? 'failed' : ''}` },
    h('summary', null,
      h('span', { class: 'tool-icon' }, icon(m.isError ? 'alert' : TOOL_ICONS[m.name] || 'bolt', 14)),
      h('span', { class: 'tool-text' }, m.summary || m.name)),
    output);
  // Output can be large; only put it in the page when the row is opened.
  row.addEventListener('toggle', () => { if (row.open && !output.textContent) output.textContent = (m.command ? `> ${m.command}\n\n` : '') + (m.content || '(no output)'); });
  return row;
}

function changesNode(m) {
  const pending = m.state === 'pending';
  const card = h('div', { class: 'changes' },
    h('div', { class: 'changes-head' },
      icon('edit', 15),
      `${m.files.length} file${m.files.length === 1 ? '' : 's'} changed`,
      pending ? null : h('span', { class: `chip state ${m.state === 'undone' ? '' : 'accent'}` }, STATE_LABEL[m.state] || m.state)),
    h('div', { class: 'changes-files' }, m.files.map((f) => fileRow(f, () => openReview(m, f.path)))));
  const actions = h('div', { class: 'changes-actions' },
    h('button', { class: 'btn small', onclick: () => openReview(m) }, icon('eye', 14), 'Review'),
    h('button', { class: 'btn small ghost', title: 'Go back to how the project was before this or any earlier change', onclick: () => openHistory(chat && chat.workspace ? chat.workspace : state.workspace) }, 'Restore points'));
  if (pending) {
    actions.append(
      h('button', { class: 'btn small danger', onclick: () => undoChange(m) }, icon('undo', 14), 'Undo'),
      h('button', { class: 'btn small', onclick: () => keepChange(m) }, icon('check', 14), 'Keep'),
      h('button', { class: 'btn small primary', onclick: () => commitChange(m, chat ? chat.workspace : state.workspace) }, icon('commit', 14), 'Commit'),
      h('span', { class: 'hint' }, 'Already saved to your files'));
  }
  card.append(actions);
  return card;
}

/** A project that was started from the chat: where it runs, and ways to look at it. */
function previewNode(m) {
  if (m.state === 'install') {
    return h('div', { class: 'changes run-card' },
      h('div', { class: 'changes-head' }, icon('download', 15), 'One step first'),
      h('div', { class: 'run-where' }, 'The packages this project needs are not downloaded yet. The Preview screen downloads them with ', h('span', { class: 'mono' }, m.command), '.'),
      h('div', { class: 'changes-actions' }, h('button', { class: 'btn small primary', onclick: () => goto('preview') }, icon('play', 14), 'Open preview')));
  }
  const parts = m.parts || [];
  const what = `${m.url || m.command || 'the project'}${parts.length ? `  ·  with ${parts.join(', ')}` : ''}`;
  return h('div', { class: 'changes run-card' },
    h('div', { class: 'changes-head' }, icon('play', 15), m.url ? 'Running on this PC' : 'Started', h('span', { class: 'grow' }),
      m.http ? h('span', { class: `chip ${m.http < 400 ? 'accent' : 'warn'}` }, m.http < 400 ? 'Page answered' : `Error ${m.http}`) : null),
    h('div', { class: 'run-where mono selectable' }, what, m.title ? h('span', { class: 'faint' }, `  ·  ${m.title}`) : null),
    h('div', { class: 'changes-actions' },
      h('button', { class: 'btn small primary', onclick: () => goto('preview') }, icon('play', 14), 'Open preview'),
      m.url ? h('button', { class: 'btn small', onclick: () => call('app.openExternal', m.url).catch(toastError) }, icon('external', 14), 'Browser') : null,
      h('button', { class: 'btn small danger', onclick: () => call('run.stop').then(() => toast('Stopped the project.', 'ok'), toastError) }, icon('stop', 14), 'Stop'),
      h('span', { class: 'hint' }, 'Say "stop it" to end it')));
}

function buildNode(m) {
  if (m.role === 'user') return h('div', { class: 'msg user' }, h('div', { class: 'bubble' }, m.content));
  if (m.role === 'assistant') return assistantNode(m);
  if (m.role === 'tool') return toolNode(m);
  if (m.role === 'changes') return changesNode(m);
  if (m.role === 'preview') return previewNode(m);
  return h('div', { hidden: true });
}

function appendMessage(m) {
  if (els.inner.querySelector('.welcome')) { stopWelcome(); clear(els.inner); }
  const stick = nearBottom();
  const node = buildNode(m);
  nodes.set(m.id, node);
  if (m.role === 'tool') {
    // Consecutive tool steps share one compact group.
    let group = els.inner.lastElementChild;
    if (!group || !group.classList.contains('steps')) { group = h('div', { class: 'steps' }); els.inner.append(group); }
    group.append(node);
  } else {
    els.inner.append(node);
  }
  if (stick || m.role === 'user') toBottom();
}

function replaceMessage(m) {
  const old = nodes.get(m.id);
  const node = buildNode(m);
  nodes.set(m.id, node);
  if (old && old.isConnected) old.replaceWith(node); else els.inner.append(node);
}

// ---- streaming --------------------------------------------------------------------
function paint(ts) {
  frame = 0;
  if (ts - lastPaint < 70) { frame = requestAnimationFrame(paint); return; }
  lastPaint = ts;
  const stick = nearBottom();
  for (const id of dirty) {
    const node = nodes.get(id);
    const data = live.get(id);
    if (!node || !data) continue;
    const md = node.querySelector('.md');
    const thinking = node.querySelector('details.thinking');
    if (md) { md.hidden = !data.content; if (data.content) md.innerHTML = renderMarkdown(data.content); }
    if (thinking) {
      thinking.hidden = !data.reasoning;
      thinking.querySelector('pre').textContent = data.reasoning;
      if (data.content && thinking.open && !thinking.dataset.user) thinking.open = false;
    }
  }
  dirty.clear();
  if (stick) toBottom();
}

function schedule(id) {
  dirty.add(id);
  if (!frame) frame = requestAnimationFrame(paint);
}

// ---- welcome ----------------------------------------------------------------------
function stopWelcome() {
  if (stopRain) { stopRain(); stopRain = null; }
}

function welcome() {
  stopWelcome();
  const sel = selectedModel();
  const hasLocal = Boolean(state.local && state.local.installed.length);
  const hasKey = Object.entries(state.settings.keys || {}).some(([id, set]) => set && id !== 'huggingface');
  const canvas = h('canvas');
  const card = (done, ico, title, text, onclick) => h('button', { class: `quick-card ${done ? 'done' : ''}`, onclick }, icon(ico, 18), h('b', null, title), h('span', null, text));
  const node = h('div', { class: 'welcome' },
    state.settings.appearance.rain ? canvas : null,
    h('div', { class: 'welcome-content' },
      h('div', { class: 'wordmark' }, 'MAQI', h('b', null, ' 1')),
      h('p', null, sel && !sel.missing
        ? 'Ask anything, or connect a project folder and tell Maqi what to change. It reads the files, makes the edits, and you decide whether to keep, undo or commit them.'
        : 'Your AI coding assistant that runs on this PC or online. Start by choosing a model.'),
      h('div', { class: 'quick' },
        card(hasLocal, 'cpu', 'Run a model on this PC', hasLocal ? 'A local model is installed' : 'Free, offline, works on 8 GB RAM', () => goto('models', { tab: 'local' })),
        card(hasKey, 'cloud', 'Connect an online model', hasKey ? 'An API key is saved' : 'Claude, GPT, Gemini and others', () => goto('models', { tab: 'online' })),
        card(Boolean(state.workspace), 'folder', 'Connect a project folder', state.workspace ? baseName(state.workspace) : 'Let Maqi read and edit your code', () => connectFolder()),
        card(Boolean(state.settings.keys.github), 'branch', 'Open a GitHub repository', state.settings.keys.github ? `Connected as ${state.settings.github.login}` : 'Clone it, edit it, push it back', () => openCloneDialog()))));
  clear(els.inner).append(node);
  // The animation only runs while the welcome screen is actually on screen.
  if (state.settings.appearance.rain && state.view === 'chat') stopRain = startRain(canvas);
}

// ---- whole-view rendering -----------------------------------------------------------
function renderAll() {
  nodes.clear();
  live.clear();
  dirty.clear();
  clear(els.inner);
  if (!chat || !chat.messages.length) { welcome(); }
  else {
    stopWelcome();
    for (const m of chat.messages) {
      appendMessage(m);
      if (m.role === 'assistant' && m.streaming) live.set(m.id, { content: m.content || '', reasoning: m.reasoning || '' });
    }
    toBottom();
  }
  renderHead();
  renderComposer();
}

function renderHead() {
  els.title.textContent = chat ? chat.title : 'New chat';
  const folder = chat && chat.messages.length ? chat.workspace : state.workspace;
  els.where.textContent = folder && state.mode === 'agent' ? folder : '';
  els.sideToggle.hidden = !state.workspace;
}

function setStatus(text) {
  clear(els.status);
  if (text) els.status.append(h('span', { class: 'spinner' }), text);
}

function renderComposer() {
  const running = isRunning();
  for (const b of els.mode.children) b.classList.toggle('active', b.dataset.mode === state.mode);
  clear(els.folder);
  els.folder.classList.toggle('set', Boolean(state.workspace));
  if (state.workspace) {
    els.folder.title = `${state.workspace}\nClick to browse the files`;
    els.folder.append(icon('folder', 14), h('span', { class: 'name' }, baseName(state.workspace)),
      h('span', { class: 'x', title: 'Disconnect folder', onclick: (e) => { e.stopPropagation(); disconnectFolder(); } }, icon('x', 12)));
  } else {
    els.folder.title = 'Choose the project folder Maqi may read and edit';
    els.folder.append(icon('folder', 14), h('span', { class: 'name' }, 'Connect folder'));
  }
  // The run button: there whenever a project folder is connected, so starting
  // the project never depends on a model understanding the word "run".
  const up = projectUp();
  els.run.hidden = !state.workspace;
  els.run.classList.toggle('on', up);
  els.run.title = up ? 'Stop the project that is running on this PC' : `Start ${baseName(state.workspace || '') || 'the project'} on this PC and open it on the Preview screen`;
  clear(els.run).append(icon(up ? 'stop' : 'play', 14), h('span', { class: 'name' }, up ? 'Stop the project' : 'Run the project'));
  // While Maqi is working, an empty box offers Stop; once something is typed
  // it offers Send, which interrupts the work and moves on to that message.
  const typed = Boolean(els.input.value.trim());
  const stop = running && !typed;
  clear(els.send);
  els.send.classList.toggle('stop', stop);
  els.send.title = stop ? 'Stop' : running ? 'Send now (interrupts what Maqi is doing)' : 'Send (Enter)';
  els.send.append(icon(stop ? 'stop' : 'send', 16));
  els.send.disabled = !running && !typed;
  els.input.placeholder = running ? 'Type the next step to interrupt and move on…'
    : state.mode === 'agent'
      ? (state.workspace ? `Tell Maqi what to do in ${baseName(state.workspace)}…` : 'Connect a folder, then tell Maqi what to change…')
      : 'Ask anything…';
  els.hint.textContent = running ? 'Enter sends your next step and interrupts the current one · Shift+Enter for a new line' : 'Enter to send · Shift+Enter for a new line · Say "run" to start the project';
  if (!running) setStatus('');
}

function renderSide() {
  const show = Boolean(state.workspace) && state.settings.ui.filesPanel !== false;
  els.root.classList.toggle('with-side', show);
  els.side.hidden = !show;
  clear(els.sideBody);
  tree = null;
  if (!show) return;
  tree = createTree({
    root: state.workspace,
    onOpen: (rel) => goto('files', { open: rel }),
    onMention: (rel) => insertText(`\`${rel}\` `),
    marks: editedMarks,
  });
  els.sideBody.append(tree.el);
}

function autosize() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(220, els.input.scrollHeight)}px`;
}

function insertText(text) {
  const { selectionStart: start, selectionEnd: end, value } = els.input;
  els.input.value = value.slice(0, start) + text + value.slice(end);
  els.input.selectionStart = els.input.selectionEnd = start + text.length;
  els.input.focus();
  autosize();
  renderComposer();
}

// ---- actions ----------------------------------------------------------------------
async function send() {
  const text = els.input.value.trim();
  if (isRunning() && !text) { call('chat.stop', chat.id).catch(toastError); return; }
  if (!text) return;
  // "run", "start the app", "stop it": the app does these itself, so no model is needed.
  const action = state.workspace ? await call('chat.intent', text, state.workspace).catch(() => '') : '';
  const model = selectedModel();
  const usable = Boolean(model && !model.missing);
  if (!action && !usable) { toast('Choose a model first.'); openModelPicker(); return; }
  if (!action && state.mode === 'agent' && !state.workspace) {
    const dir = await connectFolder();
    if (!dir) return;
  }
  const modelRef = usable ? { providerId: model.providerId, model: model.model } : undefined;
  try {
    if (!chat) {
      chat = await call('chats.create', { workspace: state.workspace, mode: state.mode, modelRef });
      state.chatId = chat.id;
    }
    els.input.value = '';
    autosize();
    // Sending while Maqi is still working ends that work first; the main process waits for it.
    if (isRunning()) setStatus('Stopping the current step…');
    if (action) await quickRun(text, action);
    else await call('chat.send', { chatId: chat.id, text, mode: state.mode, modelRef, workspace: state.mode === 'agent' ? state.workspace : '' });
  } catch (err) {
    toastError(err);
    if (!els.input.value) { els.input.value = text; autosize(); }
  }
  renderComposer();
}

/** Starts or stops the project as a line of this chat, done by the app itself. */
async function quickRun(text, action) {
  await call('chat.run', { chatId: chat.id, text, action, workspace: state.workspace });
  // The Preview screen shows the project starting, and the page as soon as it is up.
  if (action === 'start' && !/\bbrowser\b/i.test(text)) { openedPreview = true; goto('preview'); }
}

const projectUp = () => Boolean(state.workspace) && projectRun.root === state.workspace && (projectRun.state === 'starting' || projectRun.state === 'running');

/** The "Run the project" button (and "Stop the project" while it runs). */
async function runButton() {
  if (!state.workspace) return;
  const stop = projectUp();
  try {
    if (isRunning()) {
      // Maqi is in the middle of something: start or stop the project next to that work, without interrupting it.
      if (stop) await call('run.stop'); else goto('preview', { run: true });
      return;
    }
    if (!chat) {
      const model = selectedModel();
      const modelRef = model && !model.missing ? { providerId: model.providerId, model: model.model } : undefined;
      chat = await call('chats.create', { workspace: state.workspace, mode: state.mode, modelRef });
      state.chatId = chat.id;
    }
    await quickRun(stop ? 'Stop the project' : 'Run the project', stop ? 'stop' : 'start');
  } catch (err) { toastError(err); }
  renderComposer();
}

function showApproval(e) {
  const stick = nearBottom();
  const answer = (decision) => call('chat.approval', chat.id, e.requestId, decision).catch(toastError);
  const isCommand = e.kind === 'command';
  const card = h('div', { class: 'approval', dataset: { request: e.requestId } },
    h('b', null, isCommand ? 'Maqi wants to run this command in your project folder' : `Maqi wants to ${e.action} this file`),
    h('pre', { class: 'mono' }, isCommand ? e.command : e.path),
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn small primary', onclick: () => answer('allow') }, 'Allow'),
      h('button', { class: 'btn small', onclick: () => answer('always') }, isCommand ? 'Allow all commands this turn' : 'Allow all edits this turn'),
      h('button', { class: 'btn small danger', onclick: () => answer('deny') }, 'Deny')));
  els.inner.append(card);
  setStatus('Waiting for your answer…');
  if (stick) toBottom();
}

function mergeMeta(meta) {
  if (!meta) return;
  const at = state.chats.findIndex((c) => c.id === meta.id);
  if (at >= 0) state.chats[at] = meta; else state.chats.unshift(meta);
  state.chats.sort((a, b) => b.updatedAt - a.updatedAt);
  if (chat && chat.id === meta.id) { chat.title = meta.title; renderHead(); }
  emit('chats');
}

function onEvent(e) {
  if (e.type === 'running') { state.running.add(e.chatId); emit('chats'); }
  if (e.type === 'done') {
    state.running.delete(e.chatId);
    mergeMeta(e.meta);
    emit('agent-done');
    // "Run" left nothing to look at on the Preview screen (it ended, or could not start):
    // what happened is written in the chat, so that is shown again.
    if (openedPreview && chat && e.chatId === chat.id) { openedPreview = false; if (state.view === 'preview') goto('chat'); }
  }
  if (e.type === 'meta') mergeMeta(e.meta);
  if (e.type === 'file-changed') { emit('agent-edit', e.path); emit('files-changed', e.path); }
  if (!chat || e.chatId !== chat.id) return;

  switch (e.type) {
    case 'message':
      chat.messages.push(e.message);
      appendMessage(e.message);
      if (e.message.role === 'assistant' && e.message.streaming) live.set(e.message.id, { content: '', reasoning: '' });
      // The user typed "run": show the result straight away, here or in their browser.
      if (e.message.role === 'preview' && e.message.auto) {
        if (e.message.browser && e.message.url) call('app.openExternal', e.message.url).catch(toastError);
        else if (!openedPreview) goto('preview'); // already opened when "run" was typed; no second jump
        openedPreview = false;
      }
      break;
    case 'delta': {
      const data = live.get(e.messageId);
      if (!data) break;
      data.content += e.text || '';
      data.reasoning += e.reasoning || '';
      schedule(e.messageId);
      break;
    }
    case 'reset': {
      const data = live.get(e.messageId);
      if (data) { data.content = ''; data.reasoning = ''; schedule(e.messageId); }
      break;
    }
    case 'message:update': {
      const stick = nearBottom();
      live.delete(e.message.id);
      dirty.delete(e.message.id);
      const at = chat.messages.findIndex((m) => m.id === e.message.id);
      if (at >= 0) chat.messages[at] = e.message;
      replaceMessage(e.message);
      if (stick) toBottom();
      break;
    }
    case 'status': setStatus(e.text); break;
    case 'approval': showApproval(e); break;
    case 'approval:closed': {
      const card = els.inner.querySelector(`.approval[data-request="${e.requestId}"]`);
      if (card) card.remove();
      break;
    }
    case 'change-state': {
      const m = chat.messages.find((x) => x.role === 'changes' && x.checkpointId === e.checkpointId);
      if (m) { m.state = e.state; replaceMessage(m); }
      emit('files-changed');
      break;
    }
    case 'running': renderComposer(); break;
    case 'done':
      renderComposer();
      if (tree) tree.refresh();
      break;
    default:
  }
}

// ---- public -----------------------------------------------------------------------
export async function openChat(id) {
  try {
    const loaded = await call('chats.load', id);
    chat = loaded.chat;
    state.chatId = chat.id;
    if (loaded.running) state.running.add(chat.id); else state.running.delete(chat.id);
    state.mode = chat.mode === 'agent' ? 'agent' : 'chat';
    if (chat.workspace && chat.workspace !== state.workspace) await openFolder(chat.workspace);
    renderAll();
    renderSide();
    emit('chats');
  } catch (err) {
    toastError(err);
  }
}

export function newChat() {
  chat = null;
  state.chatId = null;
  renderAll();
  emit('chats');
  els.input.focus();
}

export function mount(container) {
  els.title = h('span', { class: 'title' });
  els.where = h('span', { class: 'where grow selectable' });
  els.sideToggle = h('button', { class: 'btn ghost icon small', title: 'Show or hide the project files', onclick: async () => { await setSetting('ui.filesPanel', state.settings.ui.filesPanel === false); renderSide(); } }, icon('panel'));
  els.inner = h('div', { class: 'messages-inner' });
  els.messages = h('div', { class: 'messages' }, els.inner);
  els.status = h('div', { class: 'status-line' });
  els.input = h('textarea', { class: 'composer-input', rows: 1, placeholder: 'Ask anything…' });
  els.mode = h('div', { class: 'segmented', title: 'Chat only answers. Agent can read and edit the connected folder.' },
    h('button', { dataset: { mode: 'chat' }, onclick: () => { state.mode = 'chat'; renderComposer(); renderHead(); } }, icon('chat', 14), 'Chat'),
    h('button', { dataset: { mode: 'agent' }, onclick: async () => { if (!state.workspace && !(await connectFolder())) return; state.mode = 'agent'; renderComposer(); renderHead(); } }, icon('bolt', 14), 'Agent'));
  els.folder = h('button', { class: 'folder-chip', onclick: () => (state.workspace ? goto('files') : connectFolder()) });
  els.run = h('button', { class: 'run-chip', hidden: true, onclick: runButton });
  els.send = h('button', { class: 'send', onclick: send });
  els.hint = h('div', { class: 'composer-hint' });
  els.sideBody = h('div', { class: 'panel-body' });
  els.side = h('aside', { class: 'chat-side', hidden: true },
    h('div', { class: 'panel-head' }, h('span', { class: 'title' }, 'Project files'),
      h('button', { class: 'btn ghost icon small', title: 'Refresh', onclick: () => tree && tree.refresh() }, icon('refresh', 14))),
    els.sideBody);

  els.root = h('div', { class: 'chat' },
    h('div', { class: 'chat-main' },
      h('div', { class: 'chat-head' }, els.title, els.where, els.sideToggle),
      els.messages,
      h('div', { class: 'chat-bottom' }, h('div', { class: 'chat-bottom-inner' },
        els.status,
        h('div', { class: 'composer' }, els.input, h('div', { class: 'composer-bar' }, els.mode, els.folder, els.run, h('span', { class: 'grow' }), els.send)),
        els.hint))),
    els.side);
  container.append(els.root);

  els.input.addEventListener('input', () => { autosize(); renderComposer(); });
  els.input.addEventListener('keydown', (e) => {
    // While Maqi is working, Enter with text sends it as the next step; an empty box does nothing.
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!isRunning() || els.input.value.trim()) send(); }
  });
  // Copy buttons on code blocks, and remembering when the user opens "Thinking".
  els.inner.addEventListener('click', (e) => {
    const copy = e.target.closest('[data-copy]');
    if (copy) {
      const code = copy.closest('.code').querySelector('code');
      navigator.clipboard.writeText(code.textContent).then(() => { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1200); });
      return;
    }
    const summary = e.target.closest('details.thinking > summary');
    if (summary) summary.parentElement.dataset.user = '1';
  });

  listen('chat:event', onEvent);
  // The run button follows the project: "Run the project" or, while it is up, "Stop the project".
  const runChanged = (s) => { const was = projectUp(); projectRun = { state: s.state, root: s.root }; if (was !== projectUp()) renderComposer(); };
  listen('run:event', runChanged);
  call('run.status').then(runChanged).catch(() => {});
  on('edited', () => { if (tree) tree.mark(); });
  // A file the agent has just created shows up in the tree while it is still working.
  on('agent-edit', debounce(() => { if (tree) tree.refresh(); }, 400));
  on('workspace', () => { renderSide(); renderHead(); renderComposer(); if (!chat || !chat.messages.length) welcome(); });
  on('settings', () => { if (!chat || !chat.messages.length) welcome(); });
  on('local', () => { if (!chat || !chat.messages.length) welcome(); });
  on('model', () => { if (!chat || !chat.messages.length) welcome(); });
  // A file name, or { rel, from, to } when lines were selected in the Files view.
  on('mention', (ref) => insertText(typeof ref === 'string' ? `\`${ref}\` ` : `\`${ref.rel}\` ${ref.from === ref.to ? `line ${ref.from}` : `lines ${ref.from}-${ref.to}`} `));

  renderAll();
  renderSide();
}

export function show() {
  if (!chat || !chat.messages.length) welcome();
  setTimeout(() => els.input.focus(), 0);
}

export function hide() {
  stopWelcome();
}
