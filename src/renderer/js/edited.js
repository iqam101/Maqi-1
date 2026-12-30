// Which files of the connected project Maqi has edited and the user has not
// yet kept, undone or committed. The file trees highlight these.
import { state, call, on, emit } from './state.js';
import { debounce } from './dom.js';

const marks = new Map();   // path -> 'added' | 'modified' | 'deleted'
const working = new Set(); // files touched by the turn that is still running
let ticket = 0;

const clean = (rel) => String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');

/** path -> status, for the connected folder. */
export const editedMarks = () => marks;

export async function refreshEdited() {
  const root = state.workspace;
  const mine = ++ticket;
  let pending = [];
  if (root) { try { pending = await call('changes.list', root); } catch { /* shown as nothing edited */ } }
  if (mine !== ticket) return;
  marks.clear();
  // Oldest first: a file that Maqi created and then edited is still new.
  for (const change of [...pending].reverse()) {
    for (const file of change.files) {
      const rel = clean(file.path);
      const before = marks.get(rel);
      if (file.status === 'deleted') { if (before === 'added') marks.delete(rel); else marks.set(rel, 'deleted'); }
      else if (!before || before === 'deleted') marks.set(rel, before === 'deleted' ? 'modified' : file.status);
    }
  }
  for (const rel of working) if (!marks.has(rel)) marks.set(rel, 'modified');
  emit('edited');
}

const soon = debounce(refreshEdited, 150);

export function initEdited() {
  on('workspace', () => { working.clear(); refreshEdited(); });
  // The agent has just written this file; its change is recorded when the turn ends.
  on('agent-edit', (rel) => { working.add(clean(rel)); soon(); });
  on('agent-done', () => { working.clear(); soon(); });
  on('changes-updated', soon);
  on('files-changed', soon);
  refreshEdited();
}
