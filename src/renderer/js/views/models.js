// Models view. Two tabs:
//   Run locally - the built-in engine, downloadable models picked by purpose,
//                 Hugging Face search, Ollama
//   Run online  - API keys and model lists for cloud providers
import { h, icon, clear, fmtBytes, fmtEta } from '../dom.js';
import { state, call, on, emit, listen, selectedModel } from '../state.js';
import { toast, toastError, run, confirm, prompt, modal } from '../ui.js';
import { selectModel, refreshLocal } from '../actions.js';

const els = {};
const jobs = new Map();        // download id -> latest progress
const slots = new Map();       // download id -> element that shows its progress
const openProviders = new Set();
let tab = 'local';
let use = 'all';
let fitsOnly = true;
let hub = { query: '', repos: null, files: null, repo: '', busy: false };

const FIT = {
  yes: ['accent', 'Runs well on this PC'],
  tight: ['warn', 'Will be slow on this PC'],
  no: ['danger', 'Needs more memory'],
};
const TIER = {
  tiny: 'Tiny models (up to 1.5B)',
  small: 'Small models (up to 4B)',
  medium: 'Medium models (up to 8B)',
  large: 'Large models (up to 14B)',
};

// ---- download progress ------------------------------------------------------------------
function progressView(job) {
  if (job.state === 'error') {
    return h('div', { class: 'dl' }, h('div', { class: 'dl-line', style: { color: 'var(--danger)' } }, h('span', null, job.error || 'Download failed')));
  }
  const paused = job.state === 'paused';
  const bar = h('div', { class: `progress ${job.percent == null && !paused ? 'indeterminate' : ''}` }, h('i'));
  if (job.percent != null) bar.firstChild.style.width = `${job.percent.toFixed(1)}%`;
  const left = job.total ? `${fmtBytes(job.received)} of ${fmtBytes(job.total)}` : job.status || 'Starting…';
  const right = paused ? 'Paused' : [job.speed ? `${fmtBytes(job.speed)}/s` : '', fmtEta(job.eta)].filter(Boolean).join(' · ');
  return h('div', { class: 'dl' }, bar, h('div', { class: 'dl-line' }, h('span', null, left), h('span', null, right)));
}

function onProgress(job) {
  if (job.state === 'done' || job.state === 'canceled') jobs.delete(job.id); else jobs.set(job.id, job);
  if (job.state === 'done') {
    toast(job.kind === 'engine' ? 'Local engine installed.' : job.kind === 'update' ? 'Update downloaded.' : `${job.name} is ready to use.`, 'ok');
    if (job.kind === 'ollama') call('ollama.sync').then((s) => { state.settings = s; emit('settings', s); }).catch(() => {});
    if (job.kind !== 'update') refreshLocal();
    return;
  }
  if (job.state === 'error' && job.kind !== 'update') toast(`${job.name}: ${job.error}`, 'error');
  const slot = slots.get(job.id);
  if (slot && slot.isConnected && (job.state === 'downloading')) { clear(slot).append(progressView(job)); return; }
  if (job.kind !== 'update') renderLocal();
}

// ---- local tab ----------------------------------------------------------------------------
function hardwareRow(local) {
  const hw = local.hardware;
  const engine = local.engine;
  const engineText = !engine.installed ? 'Not installed' : engine.state === 'ready' ? 'Model loaded' : engine.state === 'starting' ? 'Loading model…' : engine.state === 'error' ? 'Problem' : 'Ready';
  const cell = (k, v, s) => h('div', null, h('div', { class: 'k' }, k), h('div', { class: 'v', title: v }, v), h('div', { class: 's', title: s }, s));
  return h('div', { class: 'hw' },
    cell('Memory', `${hw.totalGB} GB RAM`, `${hw.freeGB} GB free right now`),
    cell('Processor', `${hw.logicalCores} threads`, hw.cpu),
    cell('Best fit', TIER[hw.tier], 'No graphics card needed'),
    cell('Engine', engineText, engine.model ? engine.model.replace(/\.gguf$/i, '') : engine.installed ? `llama.cpp ${engine.version}` : 'One-time 27 MB download'));
}

function engineCard(local) {
  const engine = local.engine;
  const job = jobs.get('engine');
  const card = h('div', { class: 'card engine' });
  const info = h('div', { class: 'info' });
  card.append(h('span', { class: engine.installed ? (engine.state === 'error' ? 'dot bad' : engine.state === 'starting' ? 'dot busy' : 'dot on') : 'dot' }), info);

  if (!engine.installed) {
    info.append(h('h3', null, 'Step 1: install the local engine'), h('p', null, 'A small program (llama.cpp, about 27 MB) that runs models on your processor. Installed once, inside the app\'s own folder.'));
    if (job || engine.installing) {
      const slot = h('div', { style: { flex: '1 1 260px' } }, progressView(job || { percent: null, status: 'Finding the newest version…' }));
      slots.set('engine', slot);
      card.append(slot);
    } else {
      const install = h('button', { class: 'btn primary', onclick: () => { call('local.installEngine').then(() => refreshLocal()).catch((err) => { toastError(err); refreshLocal(); }); setTimeout(refreshLocal, 150); } }, icon('download'), 'Install engine');
      card.append(install);
    }
    return card;
  }

  info.append(h('h3', null, 'Local engine'),
    h('p', null, engine.state === 'error' ? engine.error
      : engine.state === 'ready' ? `Running ${engine.model} · ${engine.contextSize} token context · ${engine.threads} threads`
      : engine.state === 'starting' ? `Loading ${engine.model}…`
      : `llama.cpp ${engine.version} (${engine.variant === 'vulkan' ? 'Vulkan' : 'CPU'}). A model is loaded when you send a message.`));
  if (job || engine.installing) {
    const slot = h('div', { style: { flex: '1 1 260px' } }, progressView(job || { percent: null, status: 'Finding the newest version…' }));
    slots.set('engine', slot);
    card.append(slot);
    return card;
  }
  if (engine.state === 'ready' || engine.state === 'starting') {
    const stop = h('button', { class: 'btn small', title: 'Frees the memory the model is using', onclick: () => run(stop, async () => { await call('local.stopEngine'); refreshLocal(); }) }, icon('stop', 14), 'Unload model');
    card.append(stop);
  }
  card.append(
    h('button', { class: 'btn small ghost', onclick: showLog }, icon('terminal', 14), 'Log'),
    h('button', { class: 'btn small ghost', title: 'Download the newest engine version', onclick: () => { call('local.installEngine').then(() => refreshLocal()).catch((err) => { toastError(err); refreshLocal(); }); setTimeout(refreshLocal, 150); } }, icon('refresh', 14), 'Update'));
  return card;
}

async function showLog() {
  const text = await call('local.engineLog').catch(() => '');
  modal({ title: 'Local engine log', wide: true, build: () => h('div', { class: 'modal-body' }, h('pre', { class: 'log' }, text || 'Nothing logged yet. The log fills in when a model is loaded.')) });
}

function installedCard(local) {
  const sel = selectedModel();
  const card = h('div', { class: 'card' }, h('h3', null, 'On this PC'));
  if (!local.installed.length) {
    card.append(h('p', { class: 'muted' }, 'No models downloaded yet. Pick one below: the green "Runs well" ones suit this PC.'));
    return card;
  }
  const list = h('div', { class: 'list' });
  for (const m of local.installed) {
    const active = sel && sel.providerId === 'local' && sel.model === m.file;
    const del = h('button', { class: 'btn small ghost danger icon', title: 'Delete this model from disk', onclick: async () => {
      if (!(await confirm({ title: 'Delete this model?', message: `${m.name} (${m.sizeGB} GB) will be removed from your disk. You can download it again later.`, okLabel: 'Delete', danger: true }))) return;
      run(del, async () => { state.local = await call('local.remove', m.file); emit('local', state.local); });
    } }, icon('trash', 14));
    list.append(h('div', { class: 'list-row' },
      h('span', { class: active ? 'dot on' : 'dot' }),
      h('div', { class: 'main' }, h('b', null, m.name), h('div', { class: 'sub' }, `${m.sizeGB} GB · ${m.purpose}`)),
      active ? h('span', { class: 'chip accent' }, 'In use') : h('button', { class: 'btn small primary', onclick: async () => { await selectModel('local', m.file); toast(`${m.name} selected.`, 'ok'); renderLocal(); } }, 'Use'),
      del));
  }
  card.append(list);
  return card;
}

function modelCard(m, local) {
  const id = `model:${m.file}`;
  const job = jobs.get(id);
  const [fitClass, fitLabel] = FIT[m.fits];
  const card = h('div', { class: `model-card ${m.recommended && m.fits === 'yes' ? 'rec' : ''}` },
    h('div', { class: 'top' },
      h('div', null, h('b', null, m.name), h('div', { class: 'maker' }, `${m.maker} · ${m.params} parameters`)),
      m.recommended && m.fits === 'yes' ? h('span', { class: 'chip accent' }, icon('spark', 12), 'Top pick') : null),
    h('p', null, m.purpose),
    h('div', { class: 'tags' },
      h('span', { class: `chip ${fitClass}`, title: `Comfortable with ${m.ramGB} GB RAM or more` }, m.fits === 'no' ? `Needs ${m.ramGB} GB RAM` : fitLabel),
      m.use.map((u) => h('span', { class: 'chip' }, local.uses[u] ? local.uses[u].label : u))));

  const foot = h('div', { class: 'foot' });
  const size = h('span', { class: 'size', title: m.ollama ? `Same model as "${m.ollama}" in Ollama` : '' }, `${m.sizeGB} GB download`);
  if (m.installed) {
    const sel = selectedModel();
    const active = sel && sel.providerId === 'local' && sel.model === m.file;
    foot.append(size, active ? h('span', { class: 'chip accent' }, icon('check', 12), 'In use') : h('button', { class: 'btn small primary', onclick: async () => { await selectModel('local', m.file); toast(`${m.name} selected.`, 'ok'); renderLocal(); } }, 'Use'));
  } else if (job && job.state !== 'error') {
    const slot = h('div', { class: 'grow' }, progressView(job));
    slots.set(id, slot);
    card.append(slot);
    foot.append(h('span', { class: 'size' }, job.state === 'paused' ? 'Paused' : 'Downloading…'),
      job.state === 'paused'
        ? h('button', { class: 'btn small', onclick: () => startDownload(m.id) }, icon('play', 14), 'Resume')
        : h('button', { class: 'btn small', onclick: () => call('local.pause', id) }, icon('pause', 14), 'Pause'),
      h('button', { class: 'btn small ghost danger', onclick: () => call('local.cancel', id).then(() => { jobs.delete(id); renderLocal(); }) }, 'Cancel'));
  } else {
    foot.append(size,
      h('button', { class: 'btn small ghost icon', title: 'Open the model page on Hugging Face', onclick: () => call('app.openExternal', m.page) }, icon('external', 14)),
      h('button', { class: `btn small ${m.fits === 'no' ? '' : 'primary'}`, onclick: () => startDownload(m.id, m) }, icon('download', 14), job ? 'Retry' : 'Download'));
  }
  card.append(foot);
  return card;
}

async function startDownload(input, m) {
  if (m && m.fits === 'no') {
    const go = await confirm({ title: 'This model is too big for this PC', message: `${m.name} wants about ${m.ramGB} GB of RAM and this PC has ${state.local.hardware.totalGB} GB. It will probably fail to load or be extremely slow.`, okLabel: 'Download anyway' });
    if (!go) return;
  }
  if (!state.local.engine.installed && !state.local.engine.installing && !jobs.has('engine')) {
    // The engine is needed to run any model, so fetch it alongside.
    call('local.installEngine').then(() => refreshLocal()).catch(toastError);
  }
  try {
    const started = await call('local.download', input);
    jobs.set(started.id, { id: started.id, name: started.file, state: 'downloading', percent: null, received: 0, total: 0 });
    renderLocal();
  } catch (err) {
    toastError(err);
  }
}

function catalogSection(local) {
  const wrap = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } });
  const chips = h('div', { class: 'row wrap' });
  const chip = (id, label, hint) => h('button', { class: `chip ${use === id ? 'active' : ''}`, title: hint || '', onclick: () => { use = id; renderLocal(); } }, label);
  chips.append(h('span', { class: 'muted' }, 'What do you need it for?'), chip('all', 'Everything'));
  for (const [id, u] of Object.entries(local.uses)) chips.append(chip(id, u.label, u.hint));
  chips.append(h('span', { class: 'grow' }),
    h('button', { class: `chip ${fitsOnly ? 'active' : ''}`, title: 'Hide models that need more memory than this PC has', onclick: () => { fitsOnly = !fitsOnly; renderLocal(); } }, icon('check', 12), 'Only what fits this PC'));
  wrap.append(chips);
  if (use !== 'all' && local.uses[use]) wrap.append(h('p', { class: 'muted small' }, local.uses[use].hint + '.'));

  const order = { yes: 0, tight: 1, no: 2 };
  const list = local.catalog
    .filter((m) => (use === 'all' || m.use.includes(use)) && (!fitsOnly || m.fits !== 'no' || m.installed))
    .sort((a, b) => (order[a.fits] - order[b.fits]) || (Number(b.recommended) - Number(a.recommended)) || (b.sizeGB - a.sizeGB));
  if (!list.length) wrap.append(h('p', { class: 'muted' }, 'No models match. Turn off "Only what fits this PC" to see larger ones.'));
  wrap.append(h('div', { class: 'model-grid' }, list.map((m) => modelCard(m, local))));
  return wrap;
}

function hubCard() {
  const input = h('input', { class: 'input', placeholder: 'Search Hugging Face (e.g. "qwen coder") or paste a link to a .gguf file', value: hub.query });
  const go = h('button', { class: 'btn', onclick: () => search() }, icon('search', 14), 'Search');
  const results = h('div', { class: 'hub-results' });
  const card = h('div', { class: 'card' },
    h('h3', null, 'Any other model from the internet'),
    h('p', { class: 'muted small', style: { marginBottom: '10px' } }, 'Hugging Face hosts thousands of GGUF models. Search by name, or paste a direct download link.'),
    h('div', { class: 'hub-box' }, input, go), results);

  const search = async () => {
    hub.query = input.value.trim();
    if (!hub.query) return;
    if (/^https?:\/\/\S+\.gguf(\?\S*)?$/i.test(hub.query)) { startDownload(hub.query); return; }
    const repoLink = /^https?:\/\/huggingface\.co\/([\w.-]+\/[\w.-]+)/.exec(hub.query);
    if (repoLink) { showRepo(repoLink[1]); return; }
    await run(go, async () => { hub.repos = await call('local.searchHub', hub.query); hub.files = null; paint(); });
  };
  const showRepo = (repo) => run(go, async () => { hub.files = await call('local.repoFiles', repo); hub.repo = repo; paint(); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });

  const paint = () => {
    clear(results);
    if (hub.files) {
      results.append(h('div', { class: 'row', style: { margin: '6px 0' } },
        h('button', { class: 'btn small ghost', onclick: () => { hub.files = null; paint(); } }, '← Back'),
        h('b', { class: 'grow truncate selectable' }, hub.repo),
        h('button', { class: 'btn small ghost', onclick: () => call('app.openExternal', `https://huggingface.co/${hub.repo}`) }, icon('external', 14), 'Model page')));
      if (!hub.files.length) results.append(h('p', { class: 'muted' }, 'This repository has no single-file GGUF downloads.'));
      const list = h('div', { class: 'list' });
      for (const f of hub.files) {
        const [fitClass, fitLabel] = FIT[f.fits];
        list.append(h('div', { class: 'list-row' },
          h('div', { class: 'main' }, h('b', { class: 'mono' }, f.file), h('div', { class: 'sub' }, `${f.sizeGB} GB`)),
          h('span', { class: `chip ${fitClass}` }, fitLabel),
          h('button', { class: 'btn small', onclick: () => startDownload(f.url) }, icon('download', 14), 'Download')));
      }
      results.append(list, h('p', { class: 'faint small', style: { marginTop: '8px' } }, 'Tip: files with "Q4_K_M" in the name are the usual balance of quality and size.'));
    } else if (hub.repos) {
      if (!hub.repos.length) results.append(h('p', { class: 'muted', style: { marginTop: '8px' } }, 'Nothing found. Try a shorter search.'));
      const list = h('div', { class: 'list' });
      for (const r of hub.repos) {
        list.append(h('div', { class: 'list-row' },
          h('div', { class: 'main' }, h('b', { class: 'selectable' }, r.repo), h('div', { class: 'sub' }, `${r.downloads.toLocaleString()} downloads`)),
          h('button', { class: 'btn small', onclick: () => showRepo(r.repo) }, 'See files')));
      }
      results.append(list);
    }
  };
  paint();
  return card;
}

function ollamaCard(local) {
  const o = local.ollama;
  const card = h('div', { class: 'card' }, h('div', { class: 'row' }, h('span', { class: o.running ? 'dot on' : 'dot' }), h('h3', { class: 'grow' }, 'Ollama'),
    o.running ? null : h('button', { class: 'btn small ghost', onclick: () => call('app.openExternal', 'https://ollama.com/download') }, icon('external', 14), 'Get Ollama')));
  if (!o.running) {
    card.append(h('p', { class: 'muted small', style: { marginTop: '4px' } }, 'Optional. If you use Ollama, start it and Maqi will list its models here and can pull new ones. Every model above already runs without it.'));
    return card;
  }
  card.append(h('p', { class: 'muted small', style: { margin: '4px 0 10px' } }, 'Ollama is running. Its models appear in the model menu under Online > Ollama.'));
  const sel = selectedModel();
  if (o.models.length) {
    const list = h('div', { class: 'list' });
    for (const m of o.models) {
      const active = sel && sel.providerId === 'ollama' && sel.model === m.name;
      list.append(h('div', { class: 'list-row' },
        h('div', { class: 'main' }, h('b', { class: 'mono' }, m.name), h('div', { class: 'sub' }, `${m.sizeGB} GB`)),
        active ? h('span', { class: 'chip accent' }, 'In use') : h('button', { class: 'btn small', onclick: async () => { state.settings = await call('ollama.sync'); await selectModel('ollama', m.name); toast(`${m.name} selected.`, 'ok'); renderLocal(); } }, 'Use')));
    }
    card.append(list);
  }
  const names = [...new Set(local.catalog.map((m) => m.ollama).filter(Boolean))];
  const input = h('input', { class: 'input', placeholder: 'Pull a model by its Ollama name, e.g. qwen2.5-coder:3b', list: 'ollama-names' });
  input.setAttribute('list', 'ollama-names');
  const pull = h('button', { class: 'btn', onclick: () => run(pull, async () => { const name = input.value.trim(); if (!name) return; const started = await call('ollama.pull', name); jobs.set(started.id, { id: started.id, kind: 'ollama', name, state: 'downloading', percent: null }); renderLocal(); }) }, icon('download', 14), 'Pull');
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') pull.click(); });
  card.append(h('div', { class: 'hub-box', style: { marginTop: '10px' } }, input, pull), h('datalist', { id: 'ollama-names' }, names.map((n) => h('option', { value: n }))));
  for (const job of jobs.values()) {
    if (job.kind !== 'ollama') continue;
    const slot = h('div', null, progressView(job));
    slots.set(job.id, slot);
    card.append(h('div', { style: { marginTop: '10px' } },
      h('div', { class: 'row small muted' }, h('span', { class: 'grow mono' }, job.name),
        h('button', { class: 'btn small ghost danger', onclick: () => call('local.cancel', job.id).then(() => { jobs.delete(job.id); renderLocal(); }) }, 'Cancel')),
      slot));
  }
  return card;
}

function renderLocal() {
  if (tab !== 'local' || !els.local) return;
  const local = state.local;
  slots.clear();
  clear(els.local);
  if (!local) { els.local.append(h('div', { class: 'row muted' }, h('span', { class: 'spinner' }), 'Checking this PC…')); return; }
  // Jobs that were already running when the view opened.
  for (const job of local.downloads) if (!jobs.has(job.id)) jobs.set(job.id, job);
  const importBtn = h('button', { class: 'btn small', onclick: () => run(importBtn, async () => { const next = await call('local.import'); if (next) { state.local = next; emit('local', next); toast('Model added.', 'ok'); } }) }, icon('upload', 14), 'Add a .gguf file from this PC');
  els.local.append(
    hardwareRow(local),
    engineCard(local),
    installedCard(local),
    h('div', { class: 'section-title' }, 'Download a model'),
    catalogSection(local),
    h('div', { class: 'section-title' }, 'More sources'),
    hubCard(),
    ollamaCard(local),
    h('div', { class: 'row wrap' }, importBtn,
      h('button', { class: 'btn small ghost', onclick: () => call('app.openFolder', 'models') }, icon('folder', 14), 'Open models folder'),
      h('span', { class: 'faint small truncate selectable' }, local.modelsDir)));
}

// ---- online tab ---------------------------------------------------------------------------
function providerCard(p) {
  const hasKey = Boolean(state.settings.keys[p.id]);
  const sel = selectedModel();
  const status = !p.needsKey ? ['', 'No key needed'] : hasKey ? ['accent', 'Key saved'] : ['', 'No key yet'];
  const details = h('details', { class: 'provider', open: openProviders.has(p.id) });
  details.addEventListener('toggle', () => { if (details.open) openProviders.add(p.id); else openProviders.delete(p.id); });
  details.append(h('summary', null,
    h('span', { class: 'twist' }, icon('chevron', 14)),
    h('b', { class: 'grow' }, p.name),
    p.models.length ? h('span', { class: 'chip' }, `${p.models.length} model${p.models.length === 1 ? '' : 's'}`) : null,
    h('span', { class: `chip ${status[0]}` }, status[1])));

  const body = h('div', { class: 'provider-body' });
  const apply = (next) => { state.settings = next; emit('settings', next); renderOnline(); };
  if (p.note) body.append(h('p', { class: 'note' }, p.note));

  if (p.needsKey) {
    const key = h('input', { class: 'input', type: 'password', autocomplete: 'off', placeholder: hasKey ? 'A key is saved. Type a new one to replace it.' : 'Paste your API key' });
    const save = h('button', { class: 'btn primary', onclick: () => run(save, async () => {
      if (!key.value.trim()) return;
      apply(await call('providers.setKey', p.id, key.value.trim()));
      toast('Key saved (encrypted on this PC).', 'ok');
      // Fetch the model list right away so there is something to choose.
      call('providers.refreshModels', p.id).then(apply).catch((err) => toast(`Saved the key, but could not list models: ${err.message}`, 'error'));
    }) }, 'Save key');
    key.addEventListener('keydown', (e) => { if (e.key === 'Enter') save.click(); });
    body.append(h('label', null, 'API key', h('div', { class: 'row' }, key, save,
      p.keyUrl ? h('button', { class: 'btn ghost', title: p.keyUrl, onclick: () => call('app.openExternal', p.keyUrl) }, icon('key', 14), 'Get a key') : null,
      hasKey ? h('button', { class: 'btn ghost danger icon', title: 'Remove the saved key', onclick: async () => apply(await call('providers.setKey', p.id, '')) }, icon('trash', 14)) : null)));
  }

  if (p.type !== 'anthropic') {
    const url = h('input', { class: 'input mono', value: p.baseUrl, placeholder: 'https://example.com/v1' });
    url.addEventListener('change', async () => { try { apply(await call('providers.save', { id: p.id, baseUrl: url.value.trim() })); } catch (err) { toastError(err); } });
    body.append(h('label', null, 'Server address', url));
  }

  const refresh = h('button', { class: 'btn small', onclick: () => run(refresh, async () => { apply(await call('providers.refreshModels', p.id)); toast('Model list updated.', 'ok'); }) }, icon('refresh', 14), 'Refresh model list');
  const add = h('button', { class: 'btn small ghost', onclick: async () => {
    const name = await prompt({ title: `Add a ${p.name} model`, label: 'Type the exact model id from the provider\'s documentation.', placeholder: 'model-id', okLabel: 'Add' });
    if (name) apply(await call('providers.save', { id: p.id, models: [...new Set([...p.models, name])] }));
  } }, icon('plus', 14), 'Add by name');
  const chips = h('div', { class: 'model-chips' });
  for (const model of p.models) {
    const active = sel && sel.providerId === p.id && sel.model === model;
    chips.append(h('button', { class: `chip ${active ? 'active' : ''}`, title: 'Use this model', onclick: async () => {
      if (p.needsKey && !hasKey && p.type !== 'anthropic') { toast('Save an API key for this provider first.'); return; }
      await selectModel(p.id, model); toast(`${model} selected.`, 'ok'); renderOnline();
    } }, model));
  }
  body.append(h('label', null, 'Models (click one to use it)', p.models.length ? chips : h('span', { class: 'faint' }, p.needsKey ? 'Save a key, then refresh the list.' : 'Start the app, then refresh the list.'), h('div', { class: 'row wrap', style: { marginTop: '4px' } }, refresh, add)));

  if (p.type === 'anthropic') {
    const effort = h('select', { class: 'select', style: { width: '220px' } }, [['default', 'Default'], ['low', 'Low (fast, cheaper)'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high']].map(([v, l]) => h('option', { value: v, selected: p.effort === v }, l)));
    effort.addEventListener('change', async () => apply(await call('providers.save', { id: p.id, effort: effort.value })));
    body.append(h('label', null, 'Thinking effort', effort));
  } else {
    const mode = h('select', { class: 'select', style: { width: '320px' } }, [['auto', 'Automatic (recommended)'], ['native', 'Built-in function calling'], ['text', 'Text protocol (for models without tool support)']].map(([v, l]) => h('option', { value: v, selected: (p.toolMode || 'auto') === v }, l)));
    mode.addEventListener('change', async () => apply(await call('providers.save', { id: p.id, toolMode: mode.value })));
    body.append(h('label', null, 'How the agent calls tools', mode));
  }

  if (!p.builtin) {
    body.append(h('div', null, h('button', { class: 'btn small danger', onclick: async () => {
      if (await confirm({ title: 'Remove this provider?', message: `${p.name} and its saved key will be removed.`, okLabel: 'Remove', danger: true })) apply(await call('providers.remove', p.id));
    } }, icon('trash', 14), 'Remove provider')));
  }
  details.append(body);
  return details;
}

async function addCustom() {
  modal({
    title: 'Add a custom provider',
    build: (close) => {
      const name = h('input', { class: 'input', placeholder: 'Name, e.g. My server' });
      const url = h('input', { class: 'input mono', placeholder: 'https://example.com/v1' });
      const needsKey = h('input', { type: 'checkbox', checked: true });
      const save = h('button', { class: 'btn primary', onclick: () => run(save, async () => {
        if (!name.value.trim() || !/^https?:\/\//.test(url.value.trim())) throw new Error('Enter a name and an address starting with http:// or https://');
        const id = `custom-${Date.now().toString(36)}`;
        state.settings = await call('providers.save', { id, name: name.value.trim(), baseUrl: url.value.trim(), needsKey: needsKey.checked });
        openProviders.add(id);
        emit('settings', state.settings);
        renderOnline();
        close();
      }) }, 'Add');
      return {
        body: h('div', { class: 'modal-body' },
          h('p', { class: 'muted' }, 'Works with any server that speaks the OpenAI chat completions API (most do).'),
          name, url, h('label', { class: 'row' }, h('span', { class: 'switch' }, needsKey, h('span')), 'This server needs an API key')),
        foot: [h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), save],
      };
    },
  });
}

function renderOnline() {
  if (tab !== 'online' || !els.online) return;
  clear(els.online);
  const ready = state.settings.providers.filter((p) => !p.needsKey || state.settings.keys[p.id]);
  els.online.append(
    h('div', { class: 'card' }, h('h3', null, 'Use models that run in the cloud'),
      h('p', { class: 'muted' }, 'Paste an API key from the provider you already pay for. Keys are encrypted and stored only on this PC, and sent only to that provider. Claude models use Anthropic\'s official SDK; if Claude declines a request the app asks Anthropic to retry it on a fallback model.')),
    h('div', { class: 'providers' }, state.settings.providers.map(providerCard)),
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: addCustom }, icon('plus', 14), 'Add a custom provider'),
      h('span', { class: 'faint small' }, `${ready.length} of ${state.settings.providers.length} ready to use`)));
}

// ---- view ---------------------------------------------------------------------------------
function renderTabs() {
  for (const b of els.tabs.children) b.classList.toggle('active', b.dataset.tab === tab);
  els.local.hidden = tab !== 'local';
  els.online.hidden = tab !== 'online';
  if (tab === 'local') renderLocal(); else renderOnline();
}

export function mount(container) {
  els.tabs = h('div', { class: 'tabs' },
    h('button', { dataset: { tab: 'local' }, onclick: () => { tab = 'local'; renderTabs(); refreshLocal(); } }, icon('cpu', 15), 'Run locally'),
    h('button', { dataset: { tab: 'online' }, onclick: () => { tab = 'online'; renderTabs(); } }, icon('cloud', 15), 'Run online'));
  els.local = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '18px' } });
  els.online = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } });
  container.append(h('div', { class: 'page' }, h('div', { class: 'page-inner' },
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Models'), h('p', null, 'Run models on this PC for free, or connect ones that run online.')), els.tabs),
    els.local, els.online)));

  listen('download:progress', onProgress);
  listen('engine:status', (engine) => { if (state.local) { state.local.engine = engine; emit('local', state.local); } });
  on('local', renderLocal);
  on('settings', () => { if (tab === 'online') renderOnline(); });
  renderTabs();
}

export function show(detail) {
  if (detail && detail.tab) tab = detail.tab;
  renderTabs();
  if (tab === 'local') refreshLocal();
}

export function hide() {}
