'use strict';
// Everything the window is allowed to ask the main process to do.
// The renderer calls  maqi.call('<name>', ...args)  and gets the result back.
const fs = require('fs');
const path = require('path');
const { app, dialog, shell, ipcMain } = require('electron');
const paths = require('./paths');
const store = require('./store');
const hardware = require('./services/hardware');
const localModels = require('./services/localModels');
const chats = require('./services/chats');
const { intent } = require('./services/agent/runner');
const ws = require('./services/workspace');
const project = require('./services/project');
const checkpoints = require('./services/checkpoints');
const git = require('./services/git');
const openai = require('./services/providers/openaiCompat');
const anthropic = require('./services/providers/anthropic');
const ollama = require('./services/ollama');
const github = require('./services/github');

function register({ getWindow, downloads, runtime, runner, quick, preview, updater, send }) {
  // Folders the user has connected. File calls are refused for anything else.
  const roots = new Set();
  const allow = (dir) => { if (dir) roots.add(path.resolve(dir)); };
  const settings = store.get();
  allow(settings.lastWorkspace);
  (settings.recentWorkspaces || []).forEach(allow);
  const root = (dir) => {
    const resolved = path.resolve(String(dir || ''));
    if (!roots.has(resolved)) throw new Error('That folder is not connected.');
    return resolved;
  };

  function rememberWorkspace(dir) {
    allow(dir);
    const recent = [dir, ...(store.get().recentWorkspaces || []).filter((d) => d !== dir)].slice(0, 8);
    store.set('recentWorkspaces', recent);
    store.set('lastWorkspace', dir);
  }

  async function providerModels(id) {
    const provider = store.provider(id);
    if (!provider) throw new Error('Unknown provider.');
    const apiKey = store.getSecret(id);
    if (provider.type === 'anthropic') return anthropic.listModels({ apiKey, baseUrl: provider.baseUrl });
    return openai.listModels({ baseUrl: provider.baseUrl, apiKey });
  }

  async function localStatus() {
    return {
      hardware: hardware.info(),
      engine: runtime.status(),
      installed: await localModels.listInstalled(),
      catalog: await localModels.catalog(),
      downloads: downloads.list(),
      modelsDir: localModels.modelsDir(),
      uses: localModels.USES,
      ollama: await ollama.status(),
    };
  }

  async function syncOllamaModels() {
    const found = await ollama.status();
    if (found.running && found.models.length) store.saveProvider({ id: 'ollama', models: found.models.map((m) => m.name) });
  }

  // Author for commits when git itself has none configured: the connected GitHub account.
  function identity() {
    const account = store.get().github;
    if (!account || !account.login) return null;
    return { name: account.name || account.login, email: `${account.id ? `${account.id}+` : ''}${account.login}@users.noreply.github.com` };
  }

  function cloneDir() {
    const custom = store.get().github.cloneDir;
    return custom && custom.trim() ? custom.trim() : path.join(app.getPath('documents'), 'Maqi Projects');
  }

  /** Keeps the "files changed" card in the chat in step with a change's new state. */
  function noteState(summary) {
    if (!summary.chatId) return;
    chats.setChangeState(summary.chatId, summary.id, summary.state);
    send('chat:event', { chatId: summary.chatId, type: 'change-state', checkpointId: summary.id, state: summary.state });
  }

  async function finishChange(id, state) {
    const summary = await checkpoints.setState(id, state);
    noteState(summary);
    return summary;
  }

  const api = {
    // ---- app -------------------------------------------------------------------
    'app.info': () => ({
      version: app.getVersion(),
      name: app.getName(),
      dataDir: paths.root,
      hardware: hardware.info(),
      portable: Boolean(process.env.PORTABLE_EXECUTABLE_FILE),
      electron: process.versions.electron,
    }),
    'app.openExternal': (url) => {
      const parsed = new URL(String(url));
      if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('Only web links can be opened.');
      return shell.openExternal(parsed.toString());
    },
    'app.openFolder': (which) => {
      const dir = which === 'models' ? localModels.modelsDir() : which === 'data' ? paths.root : null;
      if (!dir) throw new Error('Unknown folder.');
      return shell.openPath(dir);
    },
    'app.titlebar': (colors) => {
      const win = getWindow();
      if (win && win.setTitleBarOverlay && colors) {
        try { win.setTitleBarOverlay({ color: colors.color, symbolColor: colors.symbolColor, height: 40 }); } catch { /* not supported on this platform */ }
      }
    },

    // ---- settings --------------------------------------------------------------
    'settings.get': () => store.publicView(),
    'settings.set': (key, value) => { store.set(key, value); return store.publicView(); },
    'settings.pickModelsDir': async () => {
      const result = await dialog.showOpenDialog(getWindow(), { title: 'Choose where models are stored', properties: ['openDirectory', 'createDirectory'] });
      if (result.canceled || !result.filePaths[0]) return null;
      store.set('local.modelsDir', result.filePaths[0]);
      return store.publicView();
    },

    // ---- online providers ------------------------------------------------------
    'providers.save': (patch) => {
      if (!patch || !patch.id || !/^[\w-]+$/.test(patch.id)) throw new Error('Provider id may only contain letters, numbers, "-" and "_".');
      const clean = {};
      for (const key of ['id', 'name', 'baseUrl', 'models', 'toolMode', 'effort', 'needsKey']) if (key in patch) clean[key] = patch[key];
      store.saveProvider(clean);
      return store.publicView();
    },
    'providers.remove': (id) => { store.removeProvider(id); return store.publicView(); },
    'providers.setKey': (id, key) => { store.setSecret(id, key); return store.publicView(); },
    'providers.refreshModels': async (id) => {
      const models = await providerModels(id);
      if (!models.length) throw new Error('The provider returned no models.');
      store.saveProvider({ id, models });
      return store.publicView();
    },

    // ---- local models ----------------------------------------------------------
    'local.status': localStatus,
    'local.installEngine': async () => { await runtime.install(); return localStatus(); },
    'local.stopEngine': async () => { await runtime.stop(); return runtime.status(); },
    'local.engineLog': () => runtime.logLines.slice(-200).join('\n'),
    'local.load': async (file) => {
      await runtime.ensure(path.join(localModels.modelsDir(), path.basename(file)));
      return runtime.status();
    },
    'local.download': (input) => localModels.startDownload(downloads, input),
    'local.pause': (id) => downloads.pause(id),
    'local.cancel': (id) => (String(id).startsWith('ollama:') ? ollama.cancel(id) : downloads.cancel(id)),
    'ollama.pull': (name) => ollama.pull(name, (job) => {
      send('download:progress', job);
      if (job.state === 'done') syncOllamaModels().catch(() => {});
    }),
    'ollama.sync': async () => { await syncOllamaModels(); return store.publicView(); },
    'local.remove': async (file) => {
      if (runtime.current && path.basename(runtime.current.modelPath) === path.basename(file)) await runtime.stop();
      await localModels.remove(file);
      return localStatus();
    },
    'local.import': async () => {
      const result = await dialog.showOpenDialog(getWindow(), { title: 'Add a GGUF model file', properties: ['openFile'], filters: [{ name: 'GGUF models', extensions: ['gguf'] }] });
      if (result.canceled || !result.filePaths[0]) return null;
      await localModels.importFile(result.filePaths[0]);
      return localStatus();
    },
    'local.searchHub': (query) => localModels.searchHub(query),
    'local.repoFiles': (repo) => localModels.repoFiles(repo),

    // ---- chats -----------------------------------------------------------------
    'chats.list': () => chats.list(),
    'chats.create': (options) => chats.create(options || {}),
    'chats.load': (id) => ({ chat: chats.load(id), running: runner.isRunning(id) }),
    'chats.remove': (id) => { runner.stop(id); chats.remove(id); return chats.list(); },
    'chats.rename': (id, title) => chats.rename(id, title),
    'chat.send': (payload) => runner.send({ ...payload, workspace: payload.workspace ? root(payload.workspace) : '' }),
    // "run" or "stop it" typed in the chat: done by the app itself, without a model.
    'chat.intent': (text, dir) => intent(text, dir ? path.basename(String(dir)) : ''),
    'chat.run': (payload) => runner.quick({ chatId: payload.chatId, text: payload.text, action: payload.action === 'stop' ? 'stop' : 'start', workspace: root(payload.workspace) }),
    'chat.stop': (id) => runner.stop(id),
    'chat.approval': (chatId, requestId, decision) => runner.answerApproval(chatId, requestId, decision),

    // ---- project folder --------------------------------------------------------
    'ws.pick': async () => {
      const result = await dialog.showOpenDialog(getWindow(), { title: 'Connect a project folder', properties: ['openDirectory'] });
      if (result.canceled || !result.filePaths[0]) return null;
      rememberWorkspace(result.filePaths[0]);
      return result.filePaths[0];
    },
    'ws.open': (dir) => {
      const resolved = root(dir);
      if (!fs.existsSync(resolved)) throw new Error('That folder no longer exists.');
      rememberWorkspace(resolved);
      return resolved;
    },
    'ws.close': () => { store.set('lastWorkspace', ''); },
    'ws.list': (dir, rel) => ws.listDir(root(dir), rel || ''),
    'ws.read': (dir, rel) => ws.readText(root(dir), rel),
    'ws.write': async (dir, rel, content) => {
      // A save from the editor is a restore point too, so it can be gone back over.
      const base = root(dir);
      const recorder = new checkpoints.Recorder('', base, { source: 'manual' });
      await recorder.capture(rel);
      const written = await ws.writeText(base, rel, String(content));
      await recorder.finalize('kept').catch(() => null);
      return written;
    },
    'ws.reveal': (dir, rel) => shell.showItemInFolder(ws.resolveInside(root(dir), rel || '.')),
    'project.info': (dir) => project.describe(root(dir)),

    // ---- "change this part" in the Files view -----------------------------------
    'edit.propose': (input) => quick.propose({
      id: String(input.id), root: root(input.dir), rel: String(input.rel),
      startLine: input.startLine, endLine: input.endLine, instruction: input.instruction,
    }),
    'edit.stop': (id) => quick.stop(String(id)),
    'edit.apply': (input) => quick.apply({ root: root(input.dir), rel: String(input.rel), base: input.base, content: input.content, label: input.label }),

    // ---- run the project on this PC and look at it ------------------------------
    'run.suggest': (dir) => preview.suggest(root(dir)),
    'run.start': (input) => preview.start({ root: root(input.dir), kind: input.kind === 'static' ? 'static' : 'command', command: input.command, entry: input.entry, companions: input.companions }),
    'run.stop': async () => { await preview.stop(); return preview.status(); },
    'run.status': () => preview.status(),
    'run.setUrl': (url) => preview.setUrl(url),

    // ---- agent changes (review / undo / commit) ---------------------------------
    'changes.list': (dir) => checkpoints.listForWorkspace(root(dir)),
    'changes.diff': (id, rel) => checkpoints.fileDiff(id, rel),
    'changes.undo': async (id) => {
      const { revived } = await checkpoints.undo(id);
      for (const change of revived) noteState(change);
      return finishChange(id, 'undone');
    },
    // Restore points: every recorded change to the project, and going back to before one of them.
    'changes.history': async (dir) => (await checkpoints.history(root(dir))).map((change) => {
      let chat = '';
      if (change.source === 'agent') { try { chat = chats.load(change.chatId).title; } catch { /* chat was deleted */ } }
      return { ...change, chat };
    }),
    'changes.rollback': async (dir, id) => {
      const result = await checkpoints.rollback(root(dir), id);
      for (const change of result.undone) noteState(change);
      return result;
    },
    'changes.keep': (id) => finishChange(id, 'kept'),
    'changes.commit': async (id, message) => {
      const summary = await checkpoints.get(id);
      await git.commit(summary.workspace, message, summary.files.map((f) => f.path), identity());
      return finishChange(id, 'committed');
    },

    // ---- git -------------------------------------------------------------------
    'git.info': (dir) => git.info(root(dir)),
    'git.init': (dir) => git.init(root(dir)),
    'git.commit': (dir, message) => git.commit(root(dir), message, null, identity()),
    'git.push': (dir) => git.push(root(dir), store.getSecret('github')),
    'git.pull': (dir) => git.pull(root(dir), store.getSecret('github')),

    // ---- GitHub ----------------------------------------------------------------
    'github.connect': async (token) => {
      const clean = String(token || '').trim();
      if (!clean) throw new Error('Paste a GitHub token first.');
      const account = await github.user(clean);
      store.setSecret('github', clean);
      store.set('github', { ...store.get().github, login: account.login, name: account.name, id: account.id });
      return store.publicView();
    },
    'github.disconnect': () => {
      store.setSecret('github', '');
      store.set('github', { ...store.get().github, login: '', name: '', id: 0 });
      return store.publicView();
    },
    'github.repos': () => github.repos(store.getSecret('github')),
    'github.cloneDir': () => cloneDir(),
    'github.pickCloneDir': async () => {
      const result = await dialog.showOpenDialog(getWindow(), { title: 'Choose where repositories are saved', properties: ['openDirectory', 'createDirectory'] });
      if (result.canceled || !result.filePaths[0]) return null;
      store.set('github', { ...store.get().github, cloneDir: result.filePaths[0] });
      return result.filePaths[0];
    },
    'github.clone': async (input) => {
      if (!(await git.available())) throw new Error('Git is not installed on this PC. Install it from git-scm.com, then try again.');
      const repo = github.parseRepo(input);
      const parent = cloneDir();
      const dest = path.join(parent, repo.name.replace(/[<>:"/\\|?*]/g, '-'));
      if (fs.existsSync(dest) && fs.readdirSync(dest).length) {
        // Already cloned earlier: just open it instead of failing.
        const existing = await git.info(dest);
        const same = (existing.remoteUrl || '').replace(/\.git$/i, '').toLowerCase() === repo.url.replace(/\.git$/i, '').toLowerCase();
        if (!existing.isRepo || !same) throw new Error(`A different folder named "${path.basename(dest)}" already exists in ${parent}. Rename it or choose another location.`);
        rememberWorkspace(dest);
        return { dir: dest, existing: true };
      }
      fs.mkdirSync(parent, { recursive: true });
      await git.clone(repo.url, dest, {
        token: repo.github ? store.getSecret('github') : '',
        onProgress: (progress) => send('git:progress', { name: repo.name, ...progress }),
      });
      rememberWorkspace(dest);
      return { dir: dest, existing: false };
    },

    // ---- updates ---------------------------------------------------------------
    'update.check': () => updater.check(),
    'update.download': () => updater.download(),
    'update.install': () => updater.install(),
  };

  ipcMain.handle('rpc', async (event, name, args) => {
    // Only our own page may call in.
    const frame = event.senderFrame;
    if (!frame || !String(frame.url).startsWith('maqi://app/')) return { ok: false, error: 'Blocked.' };
    const fn = api[name];
    if (!fn) return { ok: false, error: `Unknown call: ${name}` };
    try {
      return { ok: true, value: await fn(...(Array.isArray(args) ? args : [])) };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err), state: err && err.state };
    }
  });

  return api;
}

module.exports = { register };
