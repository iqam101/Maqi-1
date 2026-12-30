// Lazy file tree: a folder's children are only read when it is opened, so
// huge projects (and node_modules) cost nothing until you look inside.
import { h, icon, clear } from './dom.js';
import { call } from './state.js';

/**
 * @param {{root:string, onOpen:(rel:string)=>void, onMention?:(rel:string)=>void, marks?:()=>Map<string,string>}} options
 *   marks: path -> 'added' | 'modified' for files to highlight as edited
 */
export function createTree({ root, onOpen, onMention, marks }) {
  const el = h('div', { class: 'tree' });
  const open = new Set(['']);
  let active = '';

  // Each folder remembers its newest load, so two refreshes that overlap
  // cannot both add their rows.
  const latest = new WeakMap();

  async function renderDir(container, rel, depth) {
    const ticket = {};
    latest.set(container, ticket);
    let entries;
    try {
      entries = await call('ws.list', root, rel);
    } catch (err) {
      if (latest.get(container) === ticket) clear(container).append(h('div', { class: 'tree-note' }, err.message));
      return;
    }
    if (latest.get(container) !== ticket) return;
    clear(container);
    if (!entries.length) container.append(h('div', { class: 'tree-note', style: { paddingLeft: `${10 + depth * 14}px` } }, 'Empty'));
    for (const entry of entries) {
      const isDir = entry.type === 'dir';
      const children = isDir ? h('div', { class: 'tree-children' }) : null;
      const row = h('div', {
        class: `tree-row ${isDir ? 'dir' : 'file'} ${entry.heavy ? 'heavy' : ''} ${open.has(entry.rel) && isDir ? 'open' : ''} ${entry.rel === active ? 'active' : ''}`,
        style: { paddingLeft: `${6 + depth * 14}px` },
        title: entry.rel,
        dataset: { rel: entry.rel },
        onclick: () => {
          if (isDir) {
            if (open.has(entry.rel)) { open.delete(entry.rel); row.classList.remove('open'); latest.delete(children); clear(children); }
            else { open.add(entry.rel); row.classList.add('open'); renderDir(children, entry.rel, depth + 1); }
          } else {
            setActive(entry.rel);
            onOpen(entry.rel);
          }
        },
      },
      h('span', { class: 'twist' }, isDir ? icon('chevron', 12) : null),
      h('span', { class: 'ico' }, icon(isDir ? 'folder' : 'file', 14)),
      h('span', { class: 'name' }, entry.name),
      h('span', { class: 'mark' }),
      !isDir && onMention ? h('button', { class: 'act', title: 'Mention this file in the chat', onclick: (e) => { e.stopPropagation(); onMention(entry.rel); } }, icon('at', 13)) : null);
      container.append(row);
      if (children) {
        container.append(children);
        if (open.has(entry.rel)) renderDir(children, entry.rel, depth + 1);
      }
    }
    mark(container);
  }

  /** Highlights edited files, and the folders that hold them, without reloading anything. */
  function mark(scope = el) {
    const map = marks ? marks() : null;
    const paths = map ? [...map.keys()] : [];
    for (const row of scope.querySelectorAll('.tree-row')) {
      const rel = row.dataset.rel;
      let status = '';
      if (row.classList.contains('file')) status = (map && map.get(rel)) || '';
      else if (paths.some((p) => p.startsWith(`${rel}/`))) status = 'inside';
      row.classList.toggle('edited', Boolean(status));
      const badge = row.querySelector('.mark');
      badge.textContent = status === 'added' ? 'New' : status === 'modified' ? 'Edited' : '';
      badge.className = `mark ${status}`;
      badge.title = status === 'inside' ? 'Maqi edited files in this folder' : status ? 'Edited by Maqi. Review it under "Changes by Maqi" on the Files screen.' : '';
    }
  }

  function setActive(rel) {
    active = rel;
    for (const row of el.querySelectorAll('.tree-row.active')) row.classList.remove('active');
    for (const row of el.querySelectorAll('.tree-row.file')) if (row.dataset.rel === rel) row.classList.add('active');
  }

  const refresh = () => renderDir(el, '', 0);
  refresh();
  return { el, refresh, setActive, mark: () => mark() };
}
