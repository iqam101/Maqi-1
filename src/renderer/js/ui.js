// Toasts, dialogs and popovers.
import { h, icon, clear } from './dom.js';

const toastRoot = () => document.getElementById('toast-root');
const modalRoot = () => document.getElementById('modal-root');
const popRoot = () => document.getElementById('popover-root');

export function toast(message, kind = '') {
  const el = h('div', { class: `toast ${kind}` }, String(message));
  toastRoot().append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3200);
}

export const toastError = (err) => toast(err && err.message ? err.message : String(err), 'error');

/** Wraps an async UI action: disables the button while it runs, reports errors. */
export async function run(button, fn) {
  if (button) button.disabled = true;
  try { return await fn(); } catch (err) { toastError(err); return undefined; } finally { if (button) button.disabled = false; }
}

/**
 * Opens a dialog. `build(close)` returns { body, foot? } or a Node.
 * @returns {{close: Function, el: HTMLElement}}
 */
export function modal({ title, wide = false, build, onClose }) {
  const backdrop = h('div', { class: 'modal-backdrop' });
  const close = (value) => {
    document.removeEventListener('keydown', onKey, true);
    backdrop.remove();
    if (onClose) onClose(value);
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  const built = build(close);
  const body = built instanceof Node ? built : built.body;
  const box = h('div', { class: `modal ${wide ? 'wide' : ''}`, role: 'dialog', 'aria-modal': 'true' },
    h('div', { class: 'modal-head' }, h('h3', { class: 'truncate' }, title), h('button', { class: 'btn ghost icon small', title: 'Close', onclick: () => close() }, icon('x'))),
    body,
    built.foot ? h('div', { class: 'modal-foot' }, built.foot) : null);
  backdrop.append(box);
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(); });
  document.addEventListener('keydown', onKey, true);
  modalRoot().append(backdrop);
  const focusable = box.querySelector('input, textarea, .btn.primary');
  if (focusable) setTimeout(() => focusable.focus(), 30);
  return { close, el: box };
}

/** Yes/no question. Resolves true when confirmed. */
export function confirm({ title, message, okLabel = 'OK', danger = false }) {
  return new Promise((resolve) => {
    let answered = false;
    modal({
      title,
      onClose: () => { if (!answered) resolve(false); },
      build: (close) => ({
        body: h('div', { class: 'modal-body' }, h('p', { class: 'muted selectable', style: { whiteSpace: 'pre-wrap' } }, message)),
        foot: [
          h('button', { class: 'btn', onclick: () => close() }, 'Cancel'),
          h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, onclick: () => { answered = true; resolve(true); close(); } }, okLabel),
        ],
      }),
    });
  });
}

/** One-line text question. Resolves the text, or null when cancelled. */
export function prompt({ title, label, value = '', placeholder = '', okLabel = 'OK', multiline = false }) {
  return new Promise((resolve) => {
    let answered = false;
    const input = multiline
      ? h('textarea', { class: 'textarea', placeholder, value })
      : h('input', { class: 'input', placeholder, value });
    modal({
      title,
      onClose: () => { if (!answered) resolve(null); },
      build: (close) => {
        const submit = () => { answered = true; resolve(input.value.trim()); close(); };
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (!multiline || e.ctrlKey)) { e.preventDefault(); submit(); } });
        return {
          body: h('div', { class: 'modal-body' }, label ? h('p', { class: 'muted' }, label) : null, input),
          foot: [h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: submit }, okLabel)],
        };
      },
    });
  });
}

let openPopover = null;

export function closePopover() {
  if (openPopover) { openPopover(); openPopover = null; }
}

/** Anchored popover. Clicking outside or pressing Escape closes it. */
export function popover(anchor, content, { align = 'left', width } = {}) {
  closePopover();
  const el = h('div', { class: 'popover' }, content);
  if (width) el.style.width = `${width}px`;
  popRoot().append(el);
  const rect = anchor.getBoundingClientRect();
  const box = el.getBoundingClientRect();
  let left = align === 'right' ? rect.right - box.width : rect.left;
  left = Math.max(8, Math.min(left, window.innerWidth - box.width - 8));
  let top = rect.bottom + 6;
  if (top + box.height > window.innerHeight - 8) top = Math.max(8, rect.top - box.height - 6);
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;

  const onDown = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) closePopover(); };
  const onKey = (e) => { if (e.key === 'Escape') closePopover(); };
  setTimeout(() => document.addEventListener('mousedown', onDown, true), 0);
  document.addEventListener('keydown', onKey, true);
  openPopover = () => {
    document.removeEventListener('mousedown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    el.remove();
  };
  return el;
}

export function emptyState(iconName, title, text, ...actions) {
  return h('div', { class: 'empty-state' }, icon(iconName, 34), h('h2', null, title), h('p', null, text), h('div', { class: 'row wrap', style: { justifyContent: 'center' } }, actions));
}

export { clear };
