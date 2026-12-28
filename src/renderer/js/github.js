// "Open a GitHub repository": pick one of your repositories or paste a link,
// the app clones it and connects the folder like any other project.
import { h, icon, clear } from './dom.js';
import { state, call, emit, listen } from './state.js';
import { modal, toast, toastError, run } from './ui.js';
import { goto } from './actions.js';

let progressTarget = null;
let listening = false;

function listenOnce() {
  if (listening) return;
  listening = true;
  listen('git:progress', (p) => {
    if (!progressTarget || !progressTarget.isConnected) return;
    progressTarget.bar.style.width = `${p.percent}%`;
    progressTarget.label.textContent = `${p.phase}… ${p.percent}%`;
  });
}

export function openCloneDialog() {
  listenOnce();
  const connected = Boolean(state.settings.keys.github);
  modal({
    title: 'Open a GitHub repository',
    build: (close) => {
      const input = h('input', { class: 'input', placeholder: connected ? 'Search your repositories, or paste any repository link' : 'owner/name or https://github.com/owner/name' });
      const list = h('div', { class: 'repo-list' });
      const where = h('span', { class: 'faint small truncate selectable grow' });
      const status = h('div', { class: 'dl', hidden: true });
      const bar = h('i');
      const label = h('span', null, 'Starting…');
      status.append(h('div', { class: 'progress' }, bar), h('div', { class: 'dl-line' }, label));
      let repos = [];
      let busy = false;

      const paint = () => {
        clear(list);
        if (!connected) return;
        const q = input.value.trim().toLowerCase();
        const shown = repos.filter((r) => !q || r.fullName.toLowerCase().includes(q)).slice(0, 60);
        if (!repos.length) list.append(h('div', { class: 'menu-empty' }, 'Loading your repositories…'));
        else if (!shown.length) list.append(h('div', { class: 'menu-empty' }, 'No repository of yours matches. Press Clone to use what you typed as a link.'));
        for (const r of shown) {
          list.append(h('button', { class: 'menu-item', onclick: () => start(r.fullName) },
            icon(r.private ? 'lock' : 'branch', 14),
            h('span', { class: 'grow', style: { minWidth: '0' } }, h('div', { class: 'truncate' }, r.fullName), r.description ? h('div', { class: 'sub truncate' }, r.description) : null),
            r.private ? h('span', { class: 'chip' }, 'Private') : null));
        }
      };

      const start = async (target) => {
        if (busy) return;
        const text = String(target || '').trim();
        if (!text) { toast('Type a repository first, for example owner/name.'); return; }
        busy = true;
        go.disabled = true;
        status.hidden = false;
        bar.style.width = '0%';
        label.textContent = `Cloning ${text}…`;
        progressTarget = { bar, label, get isConnected() { return status.isConnected; } };
        try {
          const result = await call('github.clone', text);
          state.workspace = result.dir;
          state.mode = 'agent';
          state.settings = await call('settings.get');
          emit('workspace', result.dir);
          toast(result.existing ? 'That repository was already on this PC, so it was opened.' : 'Repository cloned and connected.', 'ok');
          close();
          goto('files');
        } catch (err) {
          status.hidden = true;
          toastError(err);
        } finally {
          busy = false;
          go.disabled = false;
          progressTarget = null;
        }
      };

      const go = h('button', { class: 'btn primary', onclick: () => start(input.value) }, icon('download', 14), 'Clone');
      const change = h('button', { class: 'btn small', onclick: () => run(change, async () => { const dir = await call('github.pickCloneDir'); if (dir) where.textContent = dir; }) }, 'Change');
      input.addEventListener('input', paint);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') start(input.value); });

      call('github.cloneDir').then((dir) => { where.textContent = dir; where.title = dir; }).catch(() => {});
      if (connected) call('github.repos').then((found) => { repos = found; paint(); }).catch((err) => { clear(list).append(h('div', { class: 'menu-empty' }, err.message)); });
      paint();

      const account = connected
        ? h('p', { class: 'muted small' }, `Connected as ${state.settings.github.login}. Private repositories work too.`)
        : h('div', { class: 'row wrap' },
          h('span', { class: 'muted small grow' }, 'Public repositories work right away. To open private ones and push your changes, connect your GitHub account.'),
          h('button', { class: 'btn small', onclick: () => { close(); goto('settings', { section: 'github' }); } }, icon('key', 14), 'Connect GitHub'));

      return {
        body: h('div', { class: 'modal-body' }, input, connected ? list : null, account,
          h('div', { class: 'row' }, h('span', { class: 'muted small' }, 'Saved in'), where, change), status),
        foot: [h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), go],
      };
    },
  });
}
