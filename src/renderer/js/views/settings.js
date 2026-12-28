// Settings view: appearance, local engine, agent, chat, updates, about.
import { h, icon, clear, fmtBytes, fmtEta } from '../dom.js';
import { state, call, on, emit, listen, setSetting } from '../state.js';
import { toast, toastError, run } from '../ui.js';
import { refreshLocal } from '../actions.js';
import { openCloneDialog } from '../github.js';

const els = {};
let updateJob = null;      // progress of the installer download
let updateReady = false;   // installer downloaded, waiting for "Install"

const THEMES = [
  { id: 'matrix', name: 'Matrix', dark: ['#0a0f0c', '#121b16', '#2fd67a'], light: ['#f3f7f4', '#ffffff', '#0b8a4a'] },
  { id: 'ocean', name: 'Ocean', dark: ['#0a0f16', '#131b26', '#4ea8ff'], light: ['#f3f6fa', '#ffffff', '#1667c9'] },
  { id: 'amethyst', name: 'Amethyst', dark: ['#0f0c16', '#1a1526', '#a98bff'], light: ['#f6f4fb', '#ffffff', '#6a45d6'] },
  { id: 'ember', name: 'Ember', dark: ['#120e0b', '#1e1813', '#ff9a4a'], light: ['#faf6f1', '#ffffff', '#c25a0e'] },
  { id: 'slate', name: 'Slate', dark: ['#141414', '#1f1f1f', '#ededed'], light: ['#f7f7f7', '#ffffff', '#1f1f1f'] },
];

export const effectiveMode = (mode) => (mode === 'system' ? (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : mode === 'light' ? 'light' : 'dark');

// ---- small builders ---------------------------------------------------------------------
const save = (key, value) => setSetting(key, value).catch(toastError);

function field(title, hint, control, { wide = false, stack = false } = {}) {
  return h('div', { class: `field ${stack ? 'stack' : ''}` },
    h('div', { class: 'label' }, h('b', null, title), hint ? h('span', null, hint) : null),
    h('div', { class: `control ${wide ? 'wide' : ''}` }, control));
}

function toggle(key, value) {
  const input = h('input', { type: 'checkbox', checked: Boolean(value) });
  input.addEventListener('change', () => save(key, input.checked));
  return h('label', { class: 'switch' }, input, h('span'));
}

function select(key, value, options, { number = false, after } = {}) {
  const el = h('select', { class: 'select' }, options.map(([v, label]) => h('option', { value: String(v), selected: String(v) === String(value) }, label)));
  el.addEventListener('change', async () => { await save(key, number ? Number(el.value) : el.value); if (after) after(); });
  return el;
}

function segmented(key, value, options, after) {
  const wrap = h('div', { class: 'segmented' });
  for (const [v, label, ico] of options) {
    const b = h('button', { class: v === value ? 'active' : '', onclick: async () => {
      for (const c of wrap.children) c.classList.toggle('active', c === b);
      await save(key, v);
      if (after) after();
    } }, ico ? icon(ico, 14) : null, label);
    wrap.append(b);
  }
  return wrap;
}

function numberInput(key, value, { min, max, placeholder }) {
  const el = h('input', { class: 'input', type: 'number', min, max, placeholder, value: Number(value) > 0 ? String(value) : '' });
  el.addEventListener('change', () => {
    const n = el.value.trim() === '' ? 0 : Math.round(Number(el.value));
    if (!Number.isFinite(n) || n < 0 || (n !== 0 && (n < min || n > max))) { toast(`Enter a number from ${min} to ${max}, or leave it empty for automatic.`, 'error'); return; }
    save(key, n);
  });
  return el;
}

const section = (title, ...rows) => h('div', { class: 'card' }, h('h3', null, title), rows);

// ---- sections -----------------------------------------------------------------------------
function appearance(s) {
  const a = s.appearance;
  const shown = effectiveMode(a.mode);
  const grid = h('div', { class: 'theme-grid' }, THEMES.map((t) => {
    const [bg, surface, accent] = t[shown];
    return h('button', { class: `theme-swatch ${a.theme === t.id ? 'active' : ''}`, onclick: () => save('appearance.theme', t.id).then(render) },
      h('div', { class: 'preview', style: { background: bg, border: `1px solid ${surface}` } },
        h('i', { style: { width: '34%', background: accent } }),
        h('i', { style: { width: '22%', background: surface } }),
        h('i', { style: { width: '14%', background: surface } })),
      h('span', null, t.name));
  }));

  const size = h('input', { type: 'range', min: 12, max: 18, step: 1, value: a.fontSize });
  const sizeLabel = h('span', { class: 'muted', style: { width: '44px', textAlign: 'right' } }, `${a.fontSize} px`);
  size.addEventListener('input', () => { sizeLabel.textContent = `${size.value} px`; document.documentElement.style.setProperty('--fs', `${size.value}px`); });
  size.addEventListener('change', () => save('appearance.fontSize', Number(size.value)));

  return section('Appearance',
    field('Theme', 'Matrix is the default. Every theme has a dark and a light version.', grid, { stack: true }),
    field('Mode', 'System follows your Windows setting.', segmented('appearance.mode', a.mode, [['dark', 'Dark'], ['light', 'Light'], ['system', 'System']], render)),
    field('Text size', 'Makes everything in the app larger or smaller.', [size, sizeLabel]),
    field('Matrix rain', 'A quiet falling-code animation behind the start screen. Turn it off on very slow PCs.', toggle('appearance.rain', a.rain)));
}

function localEngine(s) {
  const l = s.local;
  const hw = state.app.hardware;
  const folder = h('span', { class: 'faint small truncate selectable', title: state.local ? state.local.modelsDir : '' }, state.local ? state.local.modelsDir : l.modelsDir || 'Default folder');
  const pick = h('button', { class: 'btn small', onclick: () => run(pick, async () => {
    const next = await call('settings.pickModelsDir');
    if (!next) return;
    state.settings = next; emit('settings', next);
    await refreshLocal(); render();
  }) }, 'Change');
  const token = h('input', { class: 'input', type: 'password', autocomplete: 'off', placeholder: s.keys.huggingface ? 'A token is saved' : 'Optional' });
  const saveToken = h('button', { class: 'btn small', onclick: () => run(saveToken, async () => {
    state.settings = await call('providers.setKey', 'huggingface', token.value.trim());
    emit('settings', state.settings);
    toast(token.value.trim() ? 'Token saved (encrypted on this PC).' : 'Token removed.', 'ok');
    render();
  }) }, 'Save');

  return section('Local models',
    field('Processor threads', `How many threads the engine uses. Automatic picks ${hw.recommendedThreads} on this PC.`, numberInput('local.threads', l.threads, { min: 1, max: Math.max(1, hw.logicalCores), placeholder: `Automatic (${hw.recommendedThreads})` })),
    field('Memory for the conversation', `How much text the model can keep in mind. Larger needs more RAM. Automatic picks ${hw.recommendedContext} on this PC.`,
      select('local.contextSize', l.contextSize, [[0, `Automatic (${hw.recommendedContext} tokens)`], [2048, '2048 tokens (lightest)'], [4096, '4096 tokens'], [8192, '8192 tokens'], [16384, '16384 tokens'], [32768, '32768 tokens (needs lots of RAM)']], { number: true })),
    field('Free memory when idle', 'Unloads the model after this long without a message.',
      select('local.idleUnloadMinutes', l.idleUnloadMinutes, [[5, 'After 5 minutes'], [15, 'After 15 minutes'], [60, 'After 1 hour'], [0, 'Never']], { number: true })),
    field('Engine build', 'CPU works on every PC. Vulkan can be faster if you have a graphics card. Changing this needs the engine installed again from the Models page.',
      segmented('local.engineVariant', l.engineVariant === 'vulkan' ? 'vulkan' : 'cpu', [['cpu', 'CPU'], ['vulkan', 'Vulkan (GPU)']], refreshLocal)),
    field('How the agent calls tools', 'Text works with every local model. Built-in is tidier but only some models support it.',
      segmented('local.toolMode', l.toolMode === 'native' ? 'native' : 'text', [['text', 'Text'], ['native', 'Built-in']])),
    field('Models folder', 'Model files are large. Point this at a drive with space.', [folder, pick, h('button', { class: 'btn small ghost icon', title: 'Open the folder', onclick: () => call('app.openFolder', 'models') }, icon('folder', 14))], { wide: true }),
    field('Hugging Face token', 'Only needed for models that ask you to accept a licence first.', [token, saveToken], { wide: true }));
}

function agent(s) {
  const a = s.agent;
  return section('Agent',
    field('Running commands', 'The agent can run terminal commands in your project (tests, installs, builds).',
      segmented('agent.approveCommands', a.approveCommands === 'auto' ? 'auto' : 'ask', [['ask', 'Ask me first'], ['auto', 'Run without asking']])),
    field('Editing files', 'Every edit is recorded, so you can always review and undo it afterwards.',
      segmented('agent.approveEdits', a.approveEdits === 'ask' ? 'ask' : 'auto', [['auto', 'Edit, then let me review'], ['ask', 'Ask before each edit']]), { wide: true }),
    field('Step limit', 'The agent pauses after this many steps in one turn.', numberInput('agent.maxSteps', a.maxSteps, { min: 1, max: 200, placeholder: '25' })));
}

function chat(s) {
  const c = s.chat;
  const promptBox = h('textarea', { class: 'textarea', placeholder: 'Example: Answer briefly. I work mostly with React and Python.', value: c.systemPrompt || '' });
  promptBox.addEventListener('change', () => save('chat.systemPrompt', promptBox.value));
  const temp = h('input', { type: 'range', min: 0, max: 1.5, step: 0.1, value: c.temperature });
  const tempLabel = h('span', { class: 'muted', style: { width: '30px', textAlign: 'right' } }, Number(c.temperature).toFixed(1));
  temp.addEventListener('input', () => { tempLabel.textContent = Number(temp.value).toFixed(1); });
  temp.addEventListener('change', () => save('chat.temperature', Number(temp.value)));
  return section('Chat',
    field('Your instructions', 'Added to every conversation, for every model.', promptBox, { stack: true }),
    field('Creativity', 'Lower is more exact (better for code). Higher is more varied. Claude models ignore this.', [temp, tempLabel]),
    field('Longest answer', 'The most tokens a single answer may use. Leave empty to let the app decide.', numberInput('chat.maxTokens', c.maxTokens, { min: 64, max: 128000, placeholder: 'Automatic' })));
}

function githubSection(s) {
  const connected = Boolean(s.keys.github);
  const apply = (next) => { state.settings = next; emit('settings', next); render(); };
  if (connected) {
    const off = h('button', { class: 'btn small danger', onclick: () => run(off, async () => { apply(await call('github.disconnect')); toast('GitHub disconnected. The token was removed from this PC.', 'ok'); }) }, 'Disconnect');
    return section('GitHub',
      field(`Connected as ${s.github.login}`, 'Maqi can open your repositories (private ones too), pull, and push your commits.', [
        h('button', { class: 'btn small primary', onclick: () => openCloneDialog() }, icon('branch', 14), 'Open a repository'), off], { wide: true }));
  }
  const token = h('input', { class: 'input', type: 'password', autocomplete: 'off', placeholder: 'Paste a GitHub personal access token' });
  const connect = h('button', { class: 'btn primary', onclick: () => run(connect, async () => {
    const next = await call('github.connect', token.value);
    apply(next);
    toast(`Connected to GitHub as ${next.github.login}.`, 'ok');
  }) }, 'Connect');
  token.addEventListener('keydown', (e) => { if (e.key === 'Enter') connect.click(); });
  return section('GitHub',
    field('Connect your account', 'Lets Maqi open your private repositories and push commits. Create a token on GitHub with the "repo" permission, then paste it here. It is stored encrypted on this PC and only ever sent to github.com.',
      [token, connect, h('button', { class: 'btn ghost', title: 'Opens GitHub in your browser', onclick: () => call('app.openExternal', 'https://github.com/settings/tokens/new?scopes=repo&description=Maqi+1') }, icon('external', 14), 'Create a token')], { stack: true }),
    field('Without an account', 'Public repositories can still be opened and edited; only private ones and pushing need the connection.',
      h('button', { class: 'btn small', onclick: () => openCloneDialog() }, icon('branch', 14), 'Open a repository')));
}

function updates(s) {
  const info = state.update;
  const status = h('div', { class: 'about-line' });
  const extra = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } });
  const check = h('button', { class: 'btn primary', onclick: () => run(check, async () => { await checkForUpdates(false); render(); }) }, icon('refresh', 14), 'Check for updates');

  status.append(h('span', { class: info && info.status === 'available' ? 'dot busy' : 'dot on' }),
    h('div', { class: 'grow' }, h('b', null, `Maqi 1 version ${state.app.version}`),
      h('div', { class: 'muted small' }, info ? info.message : 'Press the button to look for a newer version.')),
    check);

  if (info && (info.status === 'available' || info.status === 'manual')) {
    if (info.notes) extra.append(h('div', { class: 'release-notes' }, info.notes));
    const actions = h('div', { class: 'row wrap' });
    if (info.status === 'available') {
      if (updateReady) {
        const install = h('button', { class: 'btn primary', onclick: () => run(install, () => call('update.install')) }, icon('check', 14), 'Install and restart');
        actions.append(install, h('span', { class: 'muted small' }, 'The app closes, the installer runs, then open Maqi 1 again.'));
      } else if (updateJob && updateJob.state === 'downloading') {
        const bar = h('div', { class: 'progress' }, h('i', { style: { width: `${(updateJob.percent || 0).toFixed(1)}%` } }));
        extra.append(h('div', { class: 'dl' }, bar, h('div', { class: 'dl-line' },
          h('span', null, updateJob.total ? `${fmtBytes(updateJob.received)} of ${fmtBytes(updateJob.total)}` : 'Starting…'),
          h('span', null, [updateJob.speed ? `${fmtBytes(updateJob.speed)}/s` : '', fmtEta(updateJob.eta)].filter(Boolean).join(' · ')))));
      } else {
        const size = info.asset && info.asset.size ? ` (${fmtBytes(info.asset.size)})` : '';
        const get = h('button', { class: 'btn primary', onclick: () => {
          updateJob = { state: 'downloading', percent: 0, received: 0, total: 0 };
          render();
          call('update.download').then(() => { updateReady = true; updateJob = null; render(); }).catch((err) => { updateJob = null; toastError(err); render(); });
        } }, icon('download', 14), `Download version ${info.latest}${size}`);
        actions.append(get);
      }
    }
    actions.append(h('button', { class: 'btn ghost', onclick: () => call('app.openExternal', info.page) }, icon('external', 14), 'Open the release page'));
    extra.append(actions);
  }

  const repo = h('input', { class: 'input mono', value: s.updates.repo, placeholder: 'owner/name' });
  repo.addEventListener('change', () => save('updates.repo', repo.value.trim()));
  return section('Updates',
    h('div', { class: 'field stack' }, status, extra.childNodes.length ? extra : null),
    field('Check when the app starts', 'A small badge appears in the sidebar when a new version is out.', toggle('updates.checkOnStart', s.updates.checkOnStart)),
    field('Update source', 'The GitHub repository whose releases this app updates from.', repo));
}

function about(s) {
  const hw = state.app.hardware;
  return section('About',
    field('This PC', `${hw.cpu}`, h('span', { class: 'muted' }, `${hw.totalGB} GB RAM · ${hw.logicalCores} threads`), { wide: true }),
    field('Graphics acceleration', 'Turn off only if the window flickers or shows black areas. Takes effect the next time the app starts.', toggle('general.hardwareAcceleration', s.general.hardwareAcceleration !== false)),
    field('App data', 'Chats, settings and downloaded models live here. API keys are stored encrypted.', [
      h('span', { class: 'faint small truncate selectable', title: state.app.dataDir }, state.app.dataDir),
      h('button', { class: 'btn small', onclick: () => call('app.openFolder', 'data') }, icon('folder', 14), 'Open')], { wide: true }),
    field('Project page', 'Source code, releases and issue tracker.', h('button', { class: 'btn small ghost', onclick: () => call('app.openExternal', `https://github.com/${s.updates.repo}`) }, icon('external', 14), 'Open on GitHub')));
}

// ---- updates (shared with the sidebar badge) ----------------------------------------------
export async function checkForUpdates(quiet) {
  try {
    state.update = await call('update.check');
    emit('update', state.update);
    if (!quiet && state.update.status !== 'available') toast(state.update.message, state.update.status === 'current' ? 'ok' : '');
  } catch (err) {
    if (!quiet) toastError(err);
  }
  return state.update;
}

// ---- view ---------------------------------------------------------------------------------
function render() {
  if (!els.body || !state.settings) return;
  const s = state.settings;
  const top = els.page.scrollTop;
  const parts = { appearance: appearance(s), local: localEngine(s), agent: agent(s), chat: chat(s), github: githubSection(s), updates: updates(s), about: about(s) };
  for (const [id, node] of Object.entries(parts)) node.dataset.section = id;
  clear(els.body).append(...Object.values(parts));
  els.page.scrollTop = top;
}

export function mount(container) {
  els.body = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '18px' } });
  els.page = h('div', { class: 'page' }, h('div', { class: 'page-inner' },
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Settings'), h('p', null, 'Changes are saved as you make them.'))),
    els.body));
  container.append(els.page);

  listen('download:progress', (job) => {
    if (job.id !== 'update') return;
    if (job.state === 'error') { updateJob = null; toast(`Update download failed: ${job.error}`, 'error'); }
    else if (job.state === 'done') updateJob = null;
    else updateJob = job;
    if (state.view === 'settings') render();
  });
  on('update', () => { if (state.view === 'settings') render(); });
  on('local', () => { if (state.view === 'settings' && !els.body.contains(document.activeElement)) render(); });
}

export function show(detail) {
  render();
  if (detail && detail.section) {
    const card = els.body.querySelector(`[data-section="${detail.section}"]`);
    if (card) card.scrollIntoView({ block: 'start' });
  }
}

export function hide() {}
