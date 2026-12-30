// Files view: browse the connected project, read and edit files, review what
// the agent changed, and commit with git.
import { h, icon, clear, baseName, fmtBytes } from '../dom.js';
import { state, call, on, emit, listen, selectedModel } from '../state.js';
import { highlight } from '../markdown.js';
import { toast, toastError, run, emptyState, confirm } from '../ui.js';
import { createTree } from '../tree.js';
import { editedMarks } from '../edited.js';
import { fileRow, renderDiff, openReview, openHistory, undoChange, keepChange, commitChange } from '../changes.js';
import { connectFolder, openFolder, disconnectFolder, goto } from '../actions.js';
import { openCloneDialog } from '../github.js';
import { openModelPicker } from '../modelPicker.js';

const els = {};
let tree = null;
// The open file: { rel, content, editing, dirty, sel: {from,to}|null (selected lines),
// ask (text in the change box), ai: null | {id, phase:'writing'|'ready', ...}, scroll }
let current = null;
let view = {};      // elements of the viewer as it is drawn right now
let visible = false;

const extOf = (rel) => (rel.includes('.') ? rel.split('.').pop().toLowerCase() : '');
const LANG = { js: 'js', mjs: 'js', cjs: 'js', ts: 'ts', tsx: 'ts', jsx: 'js', py: 'python', rb: 'ruby', sh: 'bash', ps1: 'powershell', yml: 'yaml', yaml: 'yaml', toml: 'toml', html: 'html', htm: 'html', xml: 'xml', svg: 'svg', vue: 'vue', md: 'md', txt: 'text', log: 'text', css: 'css', scss: 'css', json: 'json', c: 'c', h: 'c', cpp: 'cpp', cs: 'cs', java: 'java', go: 'go', rs: 'rust', php: 'php', sql: 'sql', kt: 'kotlin', swift: 'swift' };

// ---- file viewer ---------------------------------------------------------------------
function showPlaceholder() {
  stopWriting();
  current = null;
  view = {};
  clear(els.viewer).append(emptyState('file', 'Pick a file', 'Choose a file on the left to read or edit it. Select lines in it and tell Maqi what to change, or use the @ button to mention it in the chat.'));
}

async function openFile(rel) {
  if (current && current.editing && current.dirty) {
    const leave = await confirm({ title: 'Discard your edits?', message: `You have unsaved edits in ${current.rel}.`, okLabel: 'Discard', danger: true });
    if (!leave) return;
  }
  try {
    const file = await call('ws.read', state.workspace, rel);
    stopWriting();
    current = { rel, content: file.content, binary: file.binary, truncated: file.truncated, size: file.size, editing: false, dirty: false, sel: null, ask: '', ai: null, scroll: 0 };
    renderViewer();
    if (tree) tree.setActive(rel);
  } catch (err) {
    toastError(err);
  }
}

// ---- selecting lines -------------------------------------------------------------------
const lineLabel = (sel) => (sel.from === sel.to ? `Line ${sel.from}` : `Lines ${sel.from}–${sel.to}`);

/** Height of one code line and where the first one starts, measured from what is on screen. */
function lineMetrics() {
  const count = Math.max(1, current.content.split('\n').length);
  const style = getComputedStyle(view.text);
  const top = parseFloat(style.paddingTop) || 0;
  let height = /px$/.test(style.lineHeight) ? parseFloat(style.lineHeight) : 0;
  if (!height) {
    // Fall back to measuring. A final line break adds a numbered line but no line of text.
    const drawn = Math.max(1, current.content.endsWith('\n') ? count - 1 : count);
    height = (view.text.getBoundingClientRect().height - top - (parseFloat(style.paddingBottom) || 0)) / drawn;
  }
  return { top, height, count };
}

/** The lines covered by the text the user has selected in the code, or null. */
function selectedLines() {
  const sel = window.getSelection();
  if (!sel.rangeCount || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!view.text.contains(range.startContainer) || !view.text.contains(range.endContainer)) return null;
  const lead = document.createRange();
  lead.selectNodeContents(view.text);
  lead.setEnd(range.startContainer, range.startOffset);
  const before = lead.toString();
  const picked = range.toString();
  if (!picked.trim()) return null;
  const from = before.split('\n').length;
  // A selection that ends at the start of a line does not include that line.
  const to = from + picked.replace(/\n$/, '').split('\n').length - 1;
  return { from, to };
}

function paintSelection() {
  if (!view.band) return;
  const sel = current.sel;
  view.band.hidden = !sel;
  if (sel) {
    const m = lineMetrics();
    view.band.style.top = `${m.top + (sel.from - 1) * m.height}px`;
    view.band.style.height = `${(sel.to - sel.from + 1) * m.height}px`;
  }
  clear(view.scope);
  view.scope.classList.toggle('accent', Boolean(sel));
  if (sel) {
    view.scope.append(lineLabel(sel), h('span', { class: 'x', title: 'Use the whole file instead', onclick: () => { window.getSelection().removeAllRanges(); setSelection(null); } }, icon('x', 12)));
  } else {
    view.scope.append('Whole file');
  }
  view.scope.title = sel ? 'Only these lines will be rewritten' : 'Select lines in the file to change just that part';
  view.input.placeholder = sel ? `What should change in ${lineLabel(sel).toLowerCase()}?` : 'Select the lines to change, or say what should change in this file…';
}

function setSelection(sel) {
  current.sel = sel;
  paintSelection();
}

/** Click or drag on the line numbers to pick whole lines. */
function gutterSelect(e) {
  if (e.button !== 0) return;
  e.preventDefault();
  window.getSelection().removeAllRanges();
  const m = lineMetrics();
  const lineAt = (y) => Math.min(m.count, Math.max(1, Math.floor((y - view.text.getBoundingClientRect().top - m.top) / m.height) + 1));
  const anchor = e.shiftKey && current.sel ? current.sel.from : lineAt(e.clientY);
  const extend = (y) => { const line = lineAt(y); setSelection({ from: Math.min(anchor, line), to: Math.max(anchor, line) }); };
  extend(e.clientY);
  const move = (ev) => extend(ev.clientY);
  const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', up);
}

// ---- "change this part" with the selected model ---------------------------------------------
function stopWriting() {
  if (current && current.ai && current.ai.phase === 'writing') call('edit.stop', current.ai.id).catch(() => {});
}

async function askChange() {
  const file = current;
  const instruction = view.input.value.trim();
  if (!instruction) { view.input.focus(); return; }
  const model = selectedModel();
  if (!model || model.missing) { toast('Choose a model first.'); openModelPicker(); return; }
  const id = `edit_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  file.ask = instruction;
  if (view.body && !file.ai) file.scroll = view.body.scrollTop;
  file.ai = { id, phase: 'writing', status: 'Starting…', preview: '' };
  renderViewer();
  try {
    const result = await call('edit.propose', { id, dir: state.workspace, rel: file.rel, startLine: file.sel ? file.sel.from : 0, endLine: file.sel ? file.sel.to : 0, instruction });
    if (current !== file || !file.ai || file.ai.id !== id) return; // the user moved on
    file.ai = { id, phase: 'ready', result };
  } catch (err) {
    if (current !== file || !file.ai || file.ai.id !== id) return;
    file.ai = null;
    if (err.message !== 'Stopped.') toastError(err);
  }
  renderViewer();
}

async function applyChange(button) {
  const file = current;
  const { result } = file.ai;
  await run(button, async () => {
    const summary = await call('edit.apply', { dir: state.workspace, rel: file.rel, base: result.base, content: result.content, label: file.ask });
    const fresh = await call('ws.read', state.workspace, file.rel);
    Object.assign(file, { content: fresh.content, size: fresh.size, ai: null, sel: null, ask: '' });
    toast(summary ? 'Changed. You can review or undo it under "Changes by Maqi".' : 'Nothing needed to change.', 'ok');
    if (current === file) renderViewer();
    emit('changes-updated', summary);
  });
}

function onEditEvent(e) {
  if (!current || !current.ai || current.ai.id !== e.id || current.ai.phase !== 'writing') return;
  if (e.type === 'status') { current.ai.status = e.text; if (view.status) view.status.textContent = e.text; }
  if (e.type === 'progress') {
    current.ai.preview = e.text;
    if (view.live) {
      const stick = view.body.scrollHeight - view.body.scrollTop - view.body.clientHeight < 80;
      view.live.textContent = e.text;
      if (stick) view.body.scrollTop = view.body.scrollHeight;
    }
  }
}

function askBar(file) {
  const busy = Boolean(file.ai && file.ai.phase === 'writing');
  view.scope = h('span', { class: 'chip scope' });
  view.input = h('input', { class: 'input', value: file.ask || '', disabled: busy });
  const go = h('button', { class: 'btn small primary', disabled: busy, title: 'Rewrite the selected lines with the model chosen at the top', onclick: askChange }, icon('spark', 14), file.ai ? 'Try again' : 'Change');
  view.input.addEventListener('input', () => { file.ask = view.input.value; });
  view.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); askChange(); } });
  return h('div', { class: 'ask-bar' }, view.scope, view.input, go);
}

function renderViewer() {
  const file = current;
  view = {};
  view.edited = h('span', { class: 'chip accent', hidden: !editedMarks().has(file.rel), title: 'Maqi changed this file and the change is waiting for your review, under "Changes by Maqi" on the right.' }, 'Edited');
  const head = h('div', { class: 'viewer-head' }, h('span', { class: 'path' }, file.rel), h('span', { class: 'faint small' }, fmtBytes(file.size)), view.edited);
  const body = h('div', { class: 'viewer-body' });
  view.body = body;
  let bar = null;

  if (file.binary) {
    body.append(emptyState('file', 'Binary file', 'This file is not text, so it cannot be shown here.'));
  } else if (file.ai && file.ai.phase === 'writing') {
    view.status = h('span', null, file.ai.status);
    view.live = h('pre', { class: 'proposal-live' }, file.ai.preview);
    body.append(h('div', { class: 'proposal-head' }, h('span', { class: 'spinner' }), view.status, h('span', { class: 'grow' }), h('span', { class: 'faint' }, file.sel ? lineLabel(file.sel) : 'Whole file')), view.live);
    head.append(h('button', { class: 'btn small', onclick: () => call('edit.stop', file.ai.id).catch(toastError) }, icon('stop', 14), 'Stop'));
    bar = askBar(file);
  } else if (file.ai) {
    const { result } = file.ai;
    const where = result.whole ? 'the whole file' : lineLabel(result).toLowerCase();
    const pane = h('div', { class: 'proposal-diff' });
    if (result.unchanged) pane.append(h('div', { class: 'diff-empty' }, 'The model returned the same code, so there is nothing to apply. Try describing the change in a different way.'));
    else renderDiff(pane, { ...result.diff, binary: false });
    body.append(h('div', { class: 'proposal-head' },
      icon('spark', 14), h('span', null, `Suggested change to ${where}`),
      result.unchanged ? null : h('span', { class: 'plus' }, `+${result.diff.added}`),
      result.unchanged ? null : h('span', { class: 'minus' }, `−${result.diff.removed}`),
      h('span', { class: 'grow' }), h('span', { class: 'faint' }, `Not saved yet · ${result.model}`)), pane);
    const apply = h('button', { class: 'btn small primary', disabled: result.unchanged, onclick: () => applyChange(apply) }, icon('check', 14), 'Apply');
    head.append(h('button', { class: 'btn small', onclick: () => { file.ai = null; renderViewer(); } }, 'Discard'), apply);
    bar = askBar(file);
  } else if (file.editing) {
    const area = h('textarea', { class: 'editor', spellcheck: false, value: file.content });
    area.addEventListener('input', () => { file.dirty = true; });
    area.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') { e.preventDefault(); area.setRangeText('  ', area.selectionStart, area.selectionEnd, 'end'); file.dirty = true; }
      if (e.key === 's' && e.ctrlKey) { e.preventDefault(); save.click(); }
    });
    const save = h('button', { class: 'btn small primary', onclick: () => run(save, async () => {
      await call('ws.write', state.workspace, file.rel, area.value);
      file.content = area.value;
      file.editing = false;
      file.dirty = false;
      toast('Saved.', 'ok');
      renderViewer();
      emit('files-changed', file.rel); // the side panel, and a running preview, follow the save
    }) }, icon('save', 14), 'Save');
    head.append(h('button', { class: 'btn small', onclick: () => { file.editing = false; file.dirty = false; renderViewer(); } }, 'Cancel'), save);
    body.append(area);
    setTimeout(() => area.focus(), 0);
  } else {
    const lines = file.content.split('\n');
    const numbers = h('pre', { class: 'gutter', title: 'Click or drag to select lines', onmousedown: gutterSelect }, lines.map((_, i) => i + 1).join('\n'));
    const text = h('pre', { class: 'text' });
    text.innerHTML = highlight(file.content, LANG[extOf(file.rel)] || '');
    view.text = text;
    view.band = h('div', { class: 'sel-band', hidden: true });
    const code = h('div', { class: 'code-view' }, view.band, numbers, text);
    // Selecting text picks its lines; a plain click in the code lets go of them.
    text.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      const up = () => {
        document.removeEventListener('mouseup', up);
        setTimeout(() => { if (current === file && view.text === text) setSelection(selectedLines()); }, 0);
      };
      document.addEventListener('mouseup', up);
    });
    body.append(code);
    // Element.append() would print a missing button as the word "null", so those are left out first.
    head.append(...[
      h('button', { class: 'btn small ghost', title: 'Mention this file (and the selected lines) in the chat', onclick: () => { emit('mention', file.sel ? { rel: file.rel, from: file.sel.from, to: file.sel.to } : file.rel); goto('chat'); } }, icon('at', 14), 'Ask Maqi'),
      /\.html?$/i.test(file.rel) ? h('button', { class: 'btn small ghost', title: 'See this page running, here or in your browser', onclick: () => goto('preview', { entry: file.rel }) }, icon('play', 14), 'Preview') : null,
      h('button', { class: 'btn small ghost', title: 'Show in File Explorer', onclick: () => call('ws.reveal', state.workspace, file.rel).catch(toastError) }, icon('external', 14)),
      file.truncated ? h('span', { class: 'chip warn' }, 'Too large to edit') : h('button', { class: 'btn small', title: 'Type in the file yourself', onclick: () => { file.editing = true; renderViewer(); } }, icon('edit', 14), 'Edit'),
    ].filter(Boolean));
    if (!file.truncated) bar = askBar(file);
  }
  clear(els.viewer).append(...[head, body, bar].filter(Boolean));
  if (view.band) {
    paintSelection();
    body.scrollTop = file.scroll || 0;
  } else if (view.scope) {
    // A change is being written or reviewed: the scope is fixed until it is applied or discarded.
    view.scope.classList.toggle('accent', Boolean(file.sel));
    view.scope.append(file.sel ? lineLabel(file.sel) : 'Whole file');
    view.input.placeholder = 'Say it another way to try again…';
  }
}

// ---- right side: agent changes + git ---------------------------------------------------
async function refreshSide() {
  if (!state.workspace || !visible) return;
  const root = state.workspace;
  let changes = [];
  let git = { available: false, isRepo: false, changes: [] };
  let about = null;
  try { [changes, git, about] = await Promise.all([call('changes.list', root), call('git.info', root), call('project.info', root).catch(() => null)]); } catch (err) { /* shown below as empty */ }
  if (root !== state.workspace) return;

  // What the project is written in. The agent is told the same, so it keeps to it.
  const aboutSection = h('div', { class: 'side-section' }, h('h4', null, 'Project'));
  if (about && about.languages.length) {
    aboutSection.append(h('div', { class: 'row wrap', style: { gap: '5px' } }, about.languages.map((l) => h('span', { class: 'chip', title: `${l.files} file${l.files === 1 ? '' : 's'}` }, l.name))));
    if (about.frameworks.length) aboutSection.append(h('p', { class: 'muted small' }, `Built with ${about.frameworks.join(', ')}.`));
    aboutSection.append(h('p', { class: 'faint small' }, 'Maqi keeps to these when it changes your code.'));
  } else {
    aboutSection.append(h('p', { class: 'muted small' }, 'No code files here yet.'));
  }

  const pending = changes.filter((c) => c.state === 'pending');
  const changeSection = h('div', { class: 'side-section' }, h('h4', null, 'Changes by Maqi', h('span', { class: 'grow' }), pending.length ? h('span', { class: 'chip accent' }, pending.length) : null,
    h('button', { class: 'btn small', title: 'Go back to how the project was before any earlier change', onclick: () => openHistory(root) }, icon('undo', 13), 'Restore points')));
  if (!pending.length) changeSection.append(h('p', { class: 'muted small' }, 'Nothing waiting for review. When Maqi edits files, the changes appear here so you can review, undo, keep or commit them.'));
  for (const change of pending) {
    changeSection.append(h('div', { class: 'mini-change' },
      h('div', { class: 'changes-files', style: { padding: '0', maxHeight: '120px' } }, change.files.map((f) => fileRow(f, () => openReview(change, f.path)))),
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn small', onclick: () => openReview(change) }, 'Review'),
        h('button', { class: 'btn small danger', onclick: () => undoChange(change) }, 'Undo'),
        h('button', { class: 'btn small', onclick: () => keepChange(change) }, 'Keep'),
        h('button', { class: 'btn small primary', onclick: () => commitChange(change, root) }, 'Commit'))));
  }

  const gitSection = h('div', { class: 'side-section' }, h('h4', null, 'Git', h('span', { class: 'grow' }), git.branch ? h('span', { class: 'chip' }, git.branch) : null));
  if (!git.available) {
    gitSection.append(h('p', { class: 'muted small' }, 'Git is not installed on this PC, so commits are not available here. Undo and keep still work.'),
      h('button', { class: 'btn small', onclick: () => call('app.openExternal', 'https://git-scm.com/download/win') }, icon('external', 14), 'Get Git'));
  } else if (!git.isRepo) {
    const init = h('button', { class: 'btn small', onclick: () => run(init, async () => { await call('git.init', root); toast('Repository created.', 'ok'); refreshSide(); }) }, 'Create a repository here');
    gitSection.append(h('p', { class: 'muted small' }, 'This folder is not a git repository yet.'), init);
  } else if (!git.changes.length) {
    gitSection.append(h('p', { class: 'muted small' }, 'No uncommitted changes.'));
  } else {
    const message = h('input', { class: 'input', placeholder: 'Commit message' });
    const commit = h('button', { class: 'btn small primary', onclick: () => run(commit, async () => { await call('git.commit', root, message.value); toast('Committed.', 'ok'); refreshSide(); }) }, icon('commit', 14), `Commit all (${git.changes.length})`);
    message.addEventListener('keydown', (e) => { if (e.key === 'Enter') commit.click(); });
    gitSection.append(
      h('div', { class: 'git-list' }, git.changes.map((c) => h('div', { class: 'git-file', title: c.path }, h('span', { class: `st ${c.status}` }, c.status[0].toUpperCase()), h('span', { class: 'path' }, c.path)))),
      message, h('div', { class: 'row' }, commit));
  }
  if (git.isRepo && git.remote) {
    const name = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/i.exec(git.remoteUrl || '');
    const pull = h('button', { class: 'btn small', title: 'Get the newest commits from the remote', onclick: () => run(pull, async () => { await call('git.pull', root); toast('Up to date with the remote.', 'ok'); if (tree) tree.refresh(); refreshSide(); }) }, icon('download', 14), git.behind ? `Pull (${git.behind})` : 'Pull');
    const push = h('button', { class: `btn small ${git.ahead ? 'primary' : ''}`, title: 'Send your commits to the remote', onclick: () => run(push, async () => { await call('git.push', root); toast(name ? `Pushed to ${name[1]}.` : 'Pushed.', 'ok'); refreshSide(); }) }, icon('upload', 14), git.ahead ? `Push (${git.ahead})` : 'Push');
    gitSection.append(
      h('div', { class: 'row' }, pull, push),
      h('p', { class: 'faint small truncate selectable', title: git.remoteUrl }, name ? `github.com/${name[1]}` : git.remoteUrl || git.remote),
      name && !state.settings.keys.github ? h('p', { class: 'muted small' }, 'Pushing needs your GitHub account: ', h('a', { onclick: () => goto('settings', { section: 'github' }) }, 'connect it in Settings'), '.') : null);
  } else if (git.isRepo) {
    gitSection.append(h('p', { class: 'faint small' }, 'No remote yet. Create an empty repository on GitHub, then run "git remote add origin <link>" in a terminal to be able to push.'));
  }
  clear(els.side).append(changeSection, gitSection, aboutSection);
}

// ---- layout ----------------------------------------------------------------------------
function render() {
  clear(els.root);
  tree = null;
  if (!state.workspace) {
    const recent = (state.settings.recentWorkspaces || []).slice(0, 5);
    els.root.className = 'view-fill';
    els.root.append(emptyState('folder', 'Connect a project folder',
      'Pick the folder that holds your website or app. Maqi can then show its files, and in Agent mode read and change them for you. Nothing outside that folder is touched.',
      h('button', { class: 'btn primary', onclick: () => connectFolder() }, icon('folder'), 'Choose folder'),
      h('button', { class: 'btn', onclick: () => openCloneDialog() }, icon('branch'), 'Open a GitHub repository')));
    if (recent.length) {
      els.root.firstChild.append(h('div', { class: 'list', style: { width: 'min(460px, 100%)', textAlign: 'left' } },
        h('div', { class: 'section-title', style: { margin: '14px 0 4px' } }, 'Recent'),
        recent.map((dir) => h('button', { class: 'menu-item', onclick: () => openFolder(dir) }, icon('folder', 14), h('span', { class: 'grow truncate' }, baseName(dir)), h('span', { class: 'sub truncate' }, dir)))));
    }
    return;
  }
  els.root.className = 'files';
  tree = createTree({ root: state.workspace, onOpen: openFile, onMention: (rel) => { emit('mention', rel); goto('chat'); }, marks: editedMarks });
  els.viewer = h('div', { class: 'files-viewer' });
  els.side = h('aside', { class: 'files-side' });
  els.root.append(
    h('div', { class: 'files-tree' },
      h('div', { class: 'panel-head' },
        h('span', { class: 'title', title: state.workspace }, baseName(state.workspace)),
        h('button', { class: 'btn ghost icon small', title: 'Refresh', onclick: () => { tree.refresh(); refreshSide(); } }, icon('refresh', 14)),
        h('button', { class: 'btn ghost icon small', title: 'Open another folder', onclick: () => connectFolder() }, icon('folder', 14)),
        h('button', { class: 'btn ghost icon small', title: 'Open a GitHub repository', onclick: () => openCloneDialog() }, icon('branch', 14)),
        h('button', { class: 'btn ghost icon small', title: 'Disconnect this folder', onclick: () => disconnectFolder() }, icon('x', 14))),
      h('div', { class: 'panel-body' }, tree.el)),
    els.viewer, els.side);
  showPlaceholder();
  refreshSide();
}

export function mount(container) {
  els.root = h('div', { class: 'files' });
  container.append(els.root);
  on('workspace', render);
  const filesChanged = () => {
    if (tree) tree.refresh();
    refreshSide();
    // Reload the open file if it was just rewritten (by the agent or an undo).
    if (!current || current.editing || current.ai || !visible) return;
    call('ws.read', state.workspace, current.rel)
      .then((file) => { if (current && file.content !== current.content) { Object.assign(current, { content: file.content, size: file.size }); renderViewer(); } })
      .catch(() => showPlaceholder());
  };
  on('files-changed', filesChanged);
  on('changes-updated', filesChanged);
  on('edited', () => {
    if (tree) tree.mark();
    // The "Edited by Maqi" chip on the open file follows its state.
    if (current && view.edited) view.edited.hidden = !editedMarks().has(current.rel);
  });
  listen('edit:event', onEditEvent);
  render();
}

export function show(detail) {
  visible = true;
  if (tree) tree.refresh();
  refreshSide();
  if (detail && detail.open && state.workspace) openFile(detail.open);
}

export function hide() { visible = false; }
