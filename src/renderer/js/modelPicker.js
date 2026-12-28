// The model button in the title bar and its Local / Online menu.
import { h, icon, clear } from './dom.js';
import { state, on, selectedModel } from './state.js';
import { popover, closePopover } from './ui.js';
import { goto, selectModel } from './actions.js';

let button = null;
let tab = null;

function engineDot() {
  const sel = selectedModel();
  const engine = state.local ? state.local.engine : null;
  if (!sel) return 'dot';
  if (sel.providerId !== 'local') return 'dot on';
  if (!engine) return 'dot';
  if (engine.state === 'starting') return 'dot busy';
  if (engine.state === 'error') return 'dot bad';
  return engine.state === 'ready' && engine.model === sel.model ? 'dot on' : 'dot';
}

function renderButton() {
  if (!button) return;
  const sel = selectedModel();
  clear(button);
  if (!sel || sel.missing) {
    button.append(h('span', { class: 'dot' }), h('span', { class: 'name' }, 'Choose a model'), icon('down', 14));
    return;
  }
  button.append(h('span', { class: engineDot() }), h('span', { class: 'where' }, sel.where), h('span', { class: 'name truncate' }, sel.label), icon('down', 14));
}

function menu() {
  const sel = state.settings.selected || {};
  if (!tab) tab = sel.providerId && sel.providerId !== 'local' ? 'online' : 'local';
  const body = h('div', { class: 'popover-body' });

  const item = (providerId, model, label, sub) => h('button', {
    class: `menu-item ${sel.providerId === providerId && sel.model === model ? 'active' : ''}`,
    onclick: async () => { closePopover(); await selectModel(providerId, model); },
  }, h('span', { class: 'grow truncate' }, label), sub ? h('span', { class: 'sub' }, sub) : null, sel.providerId === providerId && sel.model === model ? icon('check', 14) : null);

  const fill = () => {
    clear(body);
    if (tab === 'local') {
      const installed = state.local ? state.local.installed : [];
      if (!installed.length) body.append(h('div', { class: 'menu-empty' }, 'No local models yet. Download one and it will run on this PC, offline and free.'));
      for (const m of installed) body.append(item('local', m.file, m.name, `${m.sizeGB} GB`));
    } else {
      let any = false;
      for (const p of state.settings.providers) {
        const usable = p.models.length && (!p.needsKey || state.settings.keys[p.id] || p.type === 'anthropic');
        if (!usable) continue;
        if (p.needsKey && !state.settings.keys[p.id]) continue;
        any = true;
        body.append(h('div', { class: 'menu-group' }, p.name));
        for (const model of p.models.slice(0, 60)) body.append(item(p.id, model, model));
        if (p.models.length > 60) body.append(h('div', { class: 'menu-empty small' }, `${p.models.length - 60} more in Models > Online`));
      }
      if (!any) body.append(h('div', { class: 'menu-empty' }, 'No online provider is set up yet. Add an API key to use cloud models such as Claude, GPT or Gemini.'));
    }
  };

  const tabs = h('div', { class: 'segmented' });
  const makeTab = (id, label, ico) => {
    const b = h('button', { class: tab === id ? 'active' : '', onclick: () => { tab = id; for (const c of tabs.children) c.classList.toggle('active', c === b); fill(); } }, icon(ico, 14), label);
    return b;
  };
  tabs.append(makeTab('local', 'On this PC', 'cpu'), makeTab('online', 'Online', 'cloud'));
  fill();

  return [
    h('div', { class: 'popover-head' }, tabs),
    body,
    h('div', { class: 'popover-foot' },
      h('button', { class: 'btn small ghost', onclick: () => { closePopover(); goto('models', { tab }); } }, icon('plus', 14), tab === 'local' ? 'Get more models' : 'Add a provider or key')),
  ];
}

export function mountModelPicker(container) {
  button = h('button', { class: 'model-button', title: 'Choose which model answers', onclick: () => popover(button, menu(), { width: 360 }) });
  container.append(button);
  renderButton();
  on('settings', renderButton);
  on('local', renderButton);
  on('model', renderButton);
}

export function openModelPicker() {
  if (button) button.click();
}
