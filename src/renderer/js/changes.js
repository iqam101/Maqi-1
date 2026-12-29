// Reviewing what the agent changed: the diff window and the undo / keep /
// commit actions. Used by the chat card and by the Files view.
import { h, icon, clear } from './dom.js';
import { call, emit } from './state.js';
import { modal, confirm, toast, toastError, run } from './ui.js';

const LETTER = { added: 'A', modified: 'M', deleted: 'D' };

export function fileRow(file, onClick) {
  return h('div', { class: 'changes-file', title: file.path, onclick: onClick },
    h('span', { class: `st ${file.status}` }, LETTER[file.status] || 'M'),
    h('span', { class: 'path' }, file.path),
    file.added ? h('span', { class: 'plus' }, `+${file.added}`) : null,
    file.removed ? h('span', { class: 'minus' }, `−${file.removed}`) : null);
}

export function renderDiff(pane, diff) {
  clear(pane);
  if (diff.binary) { pane.append(h('div', { class: 'diff-empty' }, 'Binary file: no text preview.')); return; }
  if (!diff.hunks.length) { pane.append(h('div', { class: 'diff-empty' }, 'No visible text changes.')); return; }
  const root = h('div', { class: 'diff' });
  diff.hunks.forEach((hunk, index) => {
    if (index > 0) root.append(h('div', { class: 'diff-gap' }));
    const frag = document.createDocumentFragment();
    for (const line of hunk.lines) {
      frag.append(h('div', { class: `diff-line ${line.type === '+' ? 'add' : line.type === '-' ? 'del' : 'ctx'}` },
        h('span', { class: 'ln' }, line.oldNo || ''),
        h('span', { class: 'ln' }, line.newNo || ''),
        h('span', { class: 'sg' }, line.type === ' ' ? '' : line.type),
        h('span', { class: 'tx' }, line.text || ' ')));
    }
    root.append(frag);
  });
  pane.append(root);
}

/** Opens the side-by-side "files / diff" review window for one checkpoint. */
export function openReview(change, startPath) {
  modal({
    title: `Review changes (${change.files.length} file${change.files.length === 1 ? '' : 's'})`,
    wide: true,
    build: () => {
      const pane = h('div', { class: 'diff-pane' });
      const list = h('div', { class: 'diff-files' });
      const show = async (file, row) => {
        for (const r of list.children) r.classList.remove('active');
        row.style.background = '';
        row.classList.add('active');
        clear(pane).append(h('div', { class: 'diff-empty' }, 'Loading…'));
        try { renderDiff(pane, await call('changes.diff', change.checkpointId || change.id, file.path)); } catch (err) { clear(pane).append(h('div', { class: 'diff-empty' }, err.message)); }
      };
      let first = null;
      for (const file of change.files) {
        const row = fileRow(file, () => show(file, row));
        list.append(row);
        if (!first || file.path === startPath) first = [file, row];
      }
      if (first) show(first[0], first[1]);
      return h('div', { class: 'diff-layout' }, list, pane);
    },
  });
}

async function finish(promise, okMessage) {
  try {
    const summary = await promise;
    toast(okMessage, 'ok');
    emit('changes-updated', summary);
    return summary;
  } catch (err) {
    toastError(err);
    return null;
  }
}

export async function undoChange(change) {
  const id = change.checkpointId || change.id;
  const ok = await confirm({ title: 'Undo these changes?', message: `This puts ${change.files.length} file${change.files.length === 1 ? '' : 's'} back exactly as they were before Maqi edited them.`, okLabel: 'Undo changes', danger: true });
  if (!ok) return null;
  return finish(call('changes.undo', id), 'Changes undone. Your files are back as they were.');
}

export const keepChange = (change) => finish(call('changes.keep', change.checkpointId || change.id), 'Changes kept.');

// ---- restore points ----------------------------------------------------------------------
const when = (ts) => new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function describePoint(item) {
  const names = item.files.map((f) => f.path.split('/').pop());
  const files = `${names.slice(0, 2).join(', ')}${names.length > 2 ? ` and ${names.length - 2} more` : ''}`;
  if (item.source === 'rollback') return { icon: 'undo', title: `Went back to before ${when(item.target || item.createdAt)}`, sub: `${plural(item.files.length, 'file')} put back` };
  if (item.source === 'manual') return { icon: 'save', title: `You saved ${files}`, sub: 'Edited by hand on the Files screen' };
  if (item.source === 'direct') return { icon: 'spark', title: `Changed part of ${files}`, sub: item.label ? `"${item.label}"` : 'Change this part' };
  return { icon: 'bolt', title: `Maqi changed ${files}`, sub: item.chat ? `In the chat "${item.chat}"` : 'By the agent' };
}

/**
 * The list of every recorded change to the project. Any of them can be gone
 * back to: the files become what they were just before that change.
 */
export function openHistory(workspace) {
  modal({
    title: 'Restore points',
    wide: true,
    build: () => {
      const list = h('div', { class: 'history-list' });

      const load = async () => {
        let items;
        try { items = await call('changes.history', workspace); } catch (err) { clear(list).append(h('div', { class: 'diff-empty' }, err.message)); return; }
        clear(list);
        if (!items.length) {
          list.append(h('div', { class: 'diff-empty' }, 'No restore points yet. One is made each time Maqi changes your files, and each time you save a file on the Files screen.'));
          return;
        }
        items.forEach((item, index) => {
          const info = describePoint(item);
          const undone = item.state === 'undone';
          const added = item.files.reduce((n, f) => n + (f.added || 0), 0);
          const removed = item.files.reduce((n, f) => n + (f.removed || 0), 0);
          // Everything from this change on that is still in effect would be reversed.
          const reversed = items.slice(0, index + 1).filter((x) => x.state !== 'undone' && x.source !== 'rollback');
          const actions = h('div', { class: 'row' }, h('button', { class: 'btn small', onclick: () => openReview(item) }, 'Review'));
          if (!undone && item.source === 'rollback') {
            const redo = h('button', { class: 'btn small', onclick: () => run(redo, async () => {
              emit('changes-updated', await call('changes.undo', item.id));
              toast('Undone: the files are as they were before you went back.', 'ok');
              await load();
            }) }, 'Undo going back');
            actions.append(redo);
          } else if (!undone) {
            const back = h('button', { class: 'btn small primary', onclick: async () => {
              const files = new Set(reversed.flatMap((x) => x.files.map((f) => f.path)));
              const ok = await confirm({
                title: 'Go back to before this change?',
                message: `The project's files will be put back as they were just before this change (${when(item.createdAt)}).\n\n${reversed.length === 1 ? 'This change is' : `This change and the ${plural(reversed.length - 1, 'change')} made after it are`} reversed, in ${plural(files.size, 'file')}. Going back is listed here too, so you can undo it.`,
                okLabel: 'Go back',
                danger: true,
              });
              if (!ok) return;
              await run(back, async () => {
                const result = await call('changes.rollback', workspace, item.id);
                emit('changes-updated', result.summary);
                toast(`Went back. ${plural(result.undone.length, 'change')} reversed.`, 'ok');
                await load();
              });
            } }, icon('undo', 14), 'Go back to before this');
            actions.append(back);
          }
          list.append(h('div', { class: `history-row ${undone ? 'undone' : ''}` },
            h('div', { class: 'history-icon' }, icon(info.icon, 15)),
            h('div', { class: 'history-main' },
              h('div', { class: 'history-title' }, h('b', { class: 'truncate' }, info.title),
                undone ? h('span', { class: 'chip' }, 'Undone') : item.state === 'committed' ? h('span', { class: 'chip accent' }, 'Committed') : null),
              h('div', { class: 'history-sub truncate' }, `${when(item.createdAt)} · ${info.sub}`, added || removed ? ` · +${added} −${removed}` : '')),
            actions));
        });
      };

      load();
      return h('div', { class: 'modal-body history' },
        h('p', { class: 'muted small' }, 'Every change Maqi makes to this project, and every file you save on the Files screen, is a point you can go back to. Going back puts the files as they were just before that change, and can itself be undone.'),
        list);
    },
  });
}

/** Commit dialog. Explains what to do when git is missing or the folder is not a repository. */
export async function commitChange(change, workspace) {
  const id = change.checkpointId || change.id;
  let info;
  try { info = await call('git.info', workspace); } catch (err) { toastError(err); return; }
  if (!info.available) {
    toast('Git is not installed on this PC. Install it from git-scm.com to commit from here. Your changes are still saved in the files.', 'error');
    return;
  }
  const names = change.files.map((f) => f.path.split('/').pop());
  const suggestion = `Update ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;
  modal({
    title: 'Commit changes',
    build: (close) => {
      const message = h('input', { class: 'input', value: suggestion, placeholder: 'Describe what changed' });
      const note = h('p', { class: 'muted small' }, info.isRepo
        ? `Commits only the ${change.files.length} file${change.files.length === 1 ? '' : 's'} Maqi changed${info.branch ? `, on branch "${info.branch}"` : ''}.`
        : 'This folder is not a git repository yet. Committing will create one here first.');
      const commit = h('button', { class: 'btn primary', onclick: () => run(commit, async () => {
        if (!info.isRepo) await call('git.init', workspace);
        const summary = await call('changes.commit', id, message.value);
        toast('Committed.', 'ok');
        emit('changes-updated', summary);
        close();
      }) }, icon('commit'), 'Commit');
      message.addEventListener('keydown', (e) => { if (e.key === 'Enter') commit.click(); });
      return {
        body: h('div', { class: 'modal-body' }, message, note, h('div', { class: 'changes-files', style: { padding: '0', maxHeight: '160px' } }, change.files.map((f) => fileRow(f)))),
        foot: [h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), commit],
      };
    },
  });
}
