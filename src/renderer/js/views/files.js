// Files view: browse the connected project, read and edit files, review what
// the agent changed, and commit with git.
import { h, icon, clear, baseName, fmtBytes } from '../dom.js';
import { state, call, on, emit } from '../state.js';
import { highlight } from '../markdown.js';
import { toast, toastError, run, emptyState, confirm } from '../ui.js';
import { createTree } from '../tree.js';
import { fileRow, openReview, undoChange, keepChange, commitChange } from '../changes.js';
import { connectFolder, openFolder, disconnectFolder, goto } from '../actions.js';
import { openCloneDialog } from '../github.js';

const els = {};
let tree = null;
let current = null; // { rel, content, editing }
let visible = false;

const extOf = (rel) => (rel.includes('.') ? rel.split('.').pop().toLowerCase() : '');
const LANG = { js: 'js', mjs: 'js', cjs: 'js', ts: 'ts', tsx: 'ts', jsx: 'js', py: 'python', rb: 'ruby', sh: 'bash', ps1: 'powershell', yml: 'yaml', yaml: 'yaml', toml: 'toml', html: 'html', htm: 'html', xml: 'xml', svg: 'svg', vue: 'vue', md: 'md', txt: 'text', log: 'text', css: 'css', scss: 'css', json: 'json', c: 'c', h: 'c', cpp: 'cpp', cs: 'cs', java: 'java', go: 'go', rs: 'rust', php: 'php', sql: 'sql', kt: 'kotlin', swift: 'swift' };

// ---- file viewer ---------------------------------------------------------------------
function showPlaceholder() {
  current = null;
  clear(els.viewer).append(emptyState('file', 'Pick a file', 'Choose a file on the left to read or edit it. Use the @ button on a file to mention it in the chat.'));
}

async function openFile(rel) {
  if (current && current.editing && current.dirty) {
    const leave = await confirm({ title: 'Discard your edits?', message: `You have unsaved edits in ${current.rel}.`, okLabel: 'Discard', danger: true });
    if (!leave) return;
  }
  try {
    const file = await call('ws.read', state.workspace, rel);
    current = { rel, content: file.content, binary: file.binary, truncated: file.truncated, size: file.size, editing: false, dirty: false };
    renderViewer();
    if (tree) tree.setActive(rel);
  } catch (err) {
    toastError(err);
  }
}

function renderViewer() {
  const file = current;
  const head = h('div', { class: 'viewer-head' }, h('span', { class: 'path' }, file.rel), h('span', { class: 'faint small' }, fmtBytes(file.size)));
  const body = h('div', { class: 'viewer-body' });

  if (file.binary) {
    body.append(emptyState('file', 'Binary file', 'This file is not text, so it cannot be shown here.'));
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
      refreshSide();
    }) }, icon('save', 14), 'Save');
    head.append(h('button', { class: 'btn small', onclick: () => { file.editing = false; file.dirty = false; renderViewer(); } }, 'Cancel'), save);
    body.append(area);
    setTimeout(() => area.focus(), 0);
  } else {
    const lines = file.content.split('\n');
    const numbers = h('pre', { class: 'gutter' }, lines.map((_, i) => i + 1).join('\n'));
    const text = h('pre', { class: 'text' });
    text.innerHTML = highlight(file.content, LANG[extOf(file.rel)] || '');
    body.append(h('div', { class: 'code-view' }, numbers, text));
    head.append(
      h('button', { class: 'btn small ghost', title: 'Mention this file in the chat', onclick: () => { emit('mention', file.rel); goto('chat'); } }, icon('at', 14), 'Ask Maqi'),
      h('button', { class: 'btn small ghost', title: 'Show in File Explorer', onclick: () => call('ws.reveal', state.workspace, file.rel).catch(toastError) }, icon('external', 14)),
      file.truncated ? h('span', { class: 'chip warn' }, 'Too large to edit') : h('button', { class: 'btn small', onclick: () => { file.editing = true; renderViewer(); } }, icon('edit', 14), 'Edit'));
  }
  clear(els.viewer).append(head, body);
}

// ---- right side: agent changes + git ---------------------------------------------------
async function refreshSide() {
  if (!state.workspace || !visible) return;
  const root = state.workspace;
  let changes = [];
  let git = { available: false, isRepo: false, changes: [] };
  try { [changes, git] = await Promise.all([call('changes.list', root), call('git.info', root)]); } catch (err) { /* shown below as empty */ }
  if (root !== state.workspace) return;

  const pending = changes.filter((c) => c.state === 'pending');
  const changeSection = h('div', { class: 'side-section' }, h('h4', null, 'Changes by Maqi', h('span', { class: 'grow' }), pending.length ? h('span', { class: 'chip accent' }, pending.length) : null));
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
  clear(els.side).append(changeSection, gitSection);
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
  tree = createTree({ root: state.workspace, onOpen: openFile, onMention: (rel) => { emit('mention', rel); goto('chat'); } });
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
    if (!current || current.editing || !visible) return;
    call('ws.read', state.workspace, current.rel)
      .then((file) => { if (current && file.content !== current.content) { Object.assign(current, { content: file.content, size: file.size }); renderViewer(); } })
      .catch(() => showPlaceholder());
  };
  on('files-changed', filesChanged);
  on('changes-updated', filesChanged);
  render();
}

export function show(detail) {
  visible = true;
  if (tree) tree.refresh();
  refreshSide();
  if (detail && detail.open && state.workspace) openFile(detail.open);
}

export function hide() { visible = false; }
