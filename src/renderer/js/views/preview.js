// Preview view: run the connected project on this PC and look at its pages,
// here in the app or in the browser. Plain HTML sites are served straight
// from the folder; other projects are started with their own command.
import { h, icon, clear, debounce } from '../dom.js';
import { state, call, on, listen } from '../state.js';
import { toast, toastError, run, emptyState } from '../ui.js';
import { connectFolder } from '../actions.js';

const CUSTOM = '__custom__';
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i;

const els = {};
let status = { state: 'idle', root: '', kind: '', command: '', url: '', log: '', exitCode: null };
let suggestion = null; // { options: [...], install: {command, reason} | null }
let picked = 0;        // index into suggestion.options, or CUSTOM
let visible = false;
let stale = false;     // files changed while this view was hidden
let showLog = false;
let stageKey = '';
let frameUrl = '';
let installCommand = '';

const mine = () => Boolean(status.root) && status.root === state.workspace;
const active = () => mine() && (status.state === 'starting' || status.state === 'running');
const option = () => (suggestion && picked !== CUSTOM ? suggestion.options[picked] : null);

// ---- actions ---------------------------------------------------------------------------
async function refreshSuggestion() {
  const root = state.workspace;
  if (!root) { suggestion = null; return; }
  try {
    const found = await call('run.suggest', root);
    if (root !== state.workspace) return;
    suggestion = found;
    if (picked !== CUSTOM && !(picked < found.options.length)) picked = 0;
    if (!found.options.length) picked = CUSTOM;
  } catch (err) {
    suggestion = { options: [], install: null };
    picked = CUSTOM;
  }
}

async function start(input) {
  const choice = input || (picked === CUSTOM ? { kind: 'command', command: els.command.value } : option());
  if (!choice) return;
  if (choice.missing) { toast(choice.missing, 'error'); return; }
  frameUrl = '';
  try {
    status = await call('run.start', { dir: state.workspace, kind: choice.kind, command: choice.command, entry: choice.entry, companions: choice.companions });
    if (choice.kind === 'command') showLog = true;
  } catch (err) { toastError(err); }
  paint();
}

async function stop() {
  try { status = await call('run.stop'); } catch (err) { toastError(err); }
  paint();
}

function install() {
  installCommand = suggestion.install.command;
  start({ kind: 'command', command: installCommand });
}

function reload() {
  stale = false;
  if (els.frame && frameUrl) els.frame.src = frameUrl;
}

const reloadSoon = debounce(() => { if (visible) reload(); else stale = true; }, 350);

/** Shows another page of the running site, or sets the address when the command did not print one. */
async function navigate() {
  let url = els.address.value.trim();
  if (!url) return;
  const base = status.url ? new URL(status.url).origin : '';
  if (url.startsWith('/') && base) url = base + url;
  else if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  if (!LOCAL.test(url)) { toast('Only pages on this PC can be shown here, for example http://localhost:3000. Use the browser button for other sites.'); return; }
  if (active() && (!status.url || new URL(url).origin !== base)) {
    try { status = await call('run.setUrl', url); } catch (err) { toastError(err); return; }
  }
  frameUrl = url;
  stageKey = '';
  paint();
}

// ---- drawing ---------------------------------------------------------------------------
function paintBar() {
  const running = active();
  clear(els.what);
  for (const [i, o] of ((suggestion && suggestion.options) || []).entries()) els.what.append(h('option', { value: String(i) }, o.kind !== 'command' ? `${o.label} (${o.entry})` : o.companions ? o.label : `${o.label}: ${o.command.replace('{port}', '…')}`));
  els.what.append(h('option', { value: CUSTOM }, 'Another command…'));
  els.what.value = String(picked);
  els.what.disabled = running || !state.workspace;
  els.command.hidden = picked !== CUSTOM;
  els.command.disabled = running;

  clear(els.go);
  els.go.className = `btn small ${running ? 'danger' : 'primary'}`;
  els.go.append(icon(running ? 'stop' : 'play', 14), running ? 'Stop' : 'Run');
  els.go.disabled = !state.workspace;

  const url = frameUrl || (mine() ? status.url : '');
  if (document.activeElement !== els.address) els.address.value = url;
  els.address.disabled = !running;
  els.reload.disabled = !(running && url);
  els.browser.disabled = !(running && url);
  els.logToggle.classList.toggle('active', showLog);
}

function stage() {
  if (!state.workspace) {
    return emptyState('folder', 'Connect a project folder', 'Pick the folder that holds your website or app, then run it here to see its pages.',
      h('button', { class: 'btn primary', onclick: () => connectFolder() }, icon('folder'), 'Choose folder'));
  }
  if (!suggestion) return emptyState('play', 'Looking at the project…', '');
  const mineNow = mine();

  if (mineNow && status.state === 'running' && (frameUrl || status.url)) {
    frameUrl = frameUrl || status.url;
    // The page is another origin (http://127.0.0.1) in a sandboxed frame: it cannot reach the app or leave its frame.
    els.frame = h('iframe', { class: 'preview-frame', title: 'Your project', src: frameUrl });
    els.frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-same-origin allow-modals allow-popups');
    return els.frame;
  }
  els.frame = null;

  if (mineNow && status.state === 'starting') {
    return emptyState('play', 'Starting…', 'Waiting for the project to say where it is running. A first start can take a minute or two on a busy PC; the output below shows what it is doing. If it never gives an address, type it (for example localhost:3000) in the box above and press Enter.',
      h('span', { class: 'spinner' }));
  }
  if (mineNow && status.command && status.command === installCommand && status.state === 'stopped' && status.exitCode === 0 && !(suggestion.install)) {
    return emptyState('check', 'Packages downloaded', 'The project is ready to run.', h('button', { class: 'btn primary', onclick: () => start() }, icon('play'), 'Run'));
  }
  if (mineNow && status.state === 'failed') {
    return emptyState('alert', 'It stopped with an error', 'The output below shows what the project printed. Fix the problem (or ask Maqi in the chat), then run it again.',
      h('button', { class: 'btn primary', onclick: () => start() }, icon('play'), 'Run again'));
  }

  const o = option();
  if (suggestion.install && o && o.kind === 'command') {
    const get = h('button', { class: 'btn primary', onclick: () => install() }, icon('download'), `Download them (${suggestion.install.command})`);
    return emptyState('download', 'One step first', `${suggestion.install.reason} This runs "${suggestion.install.command}" in the project folder and needs the internet.`, get,
      h('button', { class: 'btn', onclick: () => start() }, 'Run anyway'));
  }
  if (o && o.missing) return emptyState('alert', 'Something is missing', o.missing);
  if (o) {
    return emptyState('play', 'See this project running', `${o.detail} The page opens here; the browser button opens it in your browser instead.`,
      h('button', { class: 'btn primary', onclick: () => start() }, icon('play'), 'Run'));
  }
  return emptyState('terminal', 'How does this project start?', 'Maqi found no HTML page and no start script here. Type the command that starts it in the box above (for example "npm run dev" or "python app.py") and press Run.');
}

function paint() {
  paintBar();
  const o = option();
  const key = [state.workspace, mine(), status.state, mine() ? status.url : '', frameUrl, status.exitCode, picked, suggestion ? suggestion.options.length : -1, suggestion && suggestion.install ? 1 : 0, o ? o.kind + (o.command || o.entry) : ''].join('|');
  if (key !== stageKey) {
    stageKey = key;
    clear(els.stage).append(stage());
  }
  const log = mine() ? status.log : '';
  els.log.hidden = !(showLog && log);
  if (!els.log.hidden) {
    const stick = els.log.scrollHeight - els.log.scrollTop - els.log.clientHeight < 60;
    els.logText.textContent = log;
    if (stick) els.log.scrollTop = els.log.scrollHeight;
  }
}

async function onStatus(next) {
  const before = status;
  status = next;
  // Started again from the chat or by the agent: its address may be a new one, so the old page is dropped.
  if (next.startedAt !== before.startedAt) frameUrl = '';
  // "npm install" finished: the project can be started now.
  if (mine() && before.state !== next.state && next.state === 'stopped' && next.command === installCommand && next.exitCode === 0) {
    await refreshSuggestion();
    toast('Packages downloaded. Press Run to start the project.', 'ok');
  }
  if (next.state === 'failed') showLog = true;
  paint();
}

// ---- public ----------------------------------------------------------------------------
export function mount(container) {
  els.what = h('select', { class: 'select', title: 'How to run this project', onchange: () => { picked = els.what.value === CUSTOM ? CUSTOM : Number(els.what.value); stageKey = ''; paint(); if (picked === CUSTOM) els.command.focus(); } });
  els.command = h('input', { class: 'input mono', placeholder: 'Start command, for example: npm run dev', hidden: true });
  els.command.addEventListener('keydown', (e) => { if (e.key === 'Enter') start(); });
  els.go = h('button', { class: 'btn small primary', onclick: () => run(els.go, () => (active() ? stop() : start())) });
  els.address = h('input', { class: 'input mono address', placeholder: 'The page address appears here', spellcheck: false });
  els.address.addEventListener('keydown', (e) => { if (e.key === 'Enter') navigate(); });
  els.reload = h('button', { class: 'btn ghost icon small', title: 'Reload the page', onclick: reload }, icon('refresh', 14));
  els.browser = h('button', { class: 'btn small', title: 'Open this page in your browser', onclick: () => call('app.openExternal', frameUrl || status.url).catch(toastError) }, icon('external', 14), 'Browser');
  els.logToggle = h('button', { class: 'btn small ghost', title: 'Show or hide what the project prints', onclick: () => { showLog = !showLog; paint(); } }, icon('terminal', 14), 'Output');
  els.stage = h('div', { class: 'preview-stage' });
  els.logText = h('pre');
  els.log = h('div', { class: 'preview-log', hidden: true }, els.logText);

  container.append(h('div', { class: 'preview' },
    h('div', { class: 'preview-bar' }, els.what, els.command, els.go, h('span', { class: 'sep' }), els.reload, els.address, els.browser, els.logToggle),
    els.stage, els.log));

  listen('run:event', onStatus);
  on('workspace', async () => {
    // One project runs at a time: leaving a folder stops what it was running.
    if (status.root && status.root !== state.workspace && (status.state === 'starting' || status.state === 'running')) call('run.stop').catch(() => {});
    suggestion = null;
    picked = 0;
    frameUrl = '';
    stageKey = '';
    if (visible) { paint(); await refreshSuggestion(); paint(); }
  });
  const changed = () => { if (active() && status.kind === 'static') reloadSoon(); };
  on('files-changed', changed);
  on('changes-updated', changed);
  call('run.status').then((s) => { status = s; if (visible) paint(); }).catch(() => {});
  paint();
}

/** detail.entry: show this HTML file of the project straight away. */
export async function show(detail) {
  visible = true;
  paint();
  await refreshSuggestion();
  stageKey = '';
  if (detail && detail.entry && state.workspace) {
    const base = active() && status.kind === 'static' && status.url ? new URL(status.url).origin : '';
    if (base) { frameUrl = `${base}/${encodeURI(detail.entry)}`; paint(); }
    else await start({ kind: 'static', entry: detail.entry });
    return;
  }
  // "Run the project" pressed in the chat while Maqi was busy: start it here, unless a step is missing first.
  if (detail && detail.run && state.workspace && !active()) {
    const o = option();
    if (o && !(suggestion.install && o.kind === 'command')) { await start(); return; }
  }
  paint();
  if (stale) reload();
}

export function hide() { visible = false; }
