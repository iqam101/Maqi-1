'use strict';
// The local engine: llama.cpp's "llama-server". It is downloaded on demand
// from the official llama.cpp releases, started with the chosen GGUF model and
// then spoken to over its OpenAI-compatible HTTP API on 127.0.0.1.
const fs = require('fs');
const fsp = fs.promises;
const net = require('net');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const paths = require('../paths');
const store = require('../store');
const hardware = require('./hardware');

const RELEASES_API = 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=15';
const ENGINE_JOB = 'engine';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message || '').toString().trim()));
      else resolve(stdout);
    });
  });
}

async function findFile(dir, name, depth = 4) {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) if (e.isFile() && e.name.toLowerCase() === name) return path.join(dir, e.name);
  if (depth <= 0) return null;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const found = await findFile(path.join(dir, e.name), name, depth - 1);
    if (found) return found;
  }
  return null;
}

class LlamaRuntime extends EventEmitter {
  constructor(downloads) {
    super();
    this.downloads = downloads;
    this.child = null;
    this.state = 'stopped'; // stopped | starting | ready | error
    this.error = null;
    this.current = null; // { key, modelPath, port, ctx, threads }
    this.starting = null;
    this.installing = false;
    this.busy = 0;
    this.idleTimer = null;
    this.logLines = [];
  }

  get variant() { return store.get().local.engineVariant === 'vulkan' ? 'vulkan' : 'cpu'; }
  dir(variant = this.variant) { return path.join(paths.runtimeDir, `llama-${variant}`); }

  meta(variant = this.variant) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(this.dir(variant), 'maqi-engine.json'), 'utf8'));
      return fs.existsSync(meta.exe) ? meta : null;
    } catch { return null; }
  }

  status() {
    const meta = this.meta();
    return {
      variant: this.variant,
      installed: Boolean(meta),
      version: meta ? meta.version : null,
      installing: this.installing,
      state: this.state,
      error: this.error,
      model: this.current ? path.basename(this.current.modelPath) : null,
      contextSize: this.current ? this.current.ctx : null,
      threads: this.current ? this.current.threads : null,
    };
  }

  changed() { this.emit('status', this.status()); }

  log(text) {
    for (const line of String(text).split(/\r?\n/)) {
      if (!line.trim()) continue;
      this.logLines.push(line);
      if (this.logLines.length > 400) this.logLines.shift();
    }
  }

  // ---- install ---------------------------------------------------------------

  /** Newest llama.cpp release that actually contains a Windows build for us. */
  async latestAsset(variant = this.variant) {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    const wanted = new RegExp(`^llama-.*-bin-win-${variant}-${arch}\\.zip$`);
    const res = await fetch(RELEASES_API, { headers: { 'User-Agent': 'Maqi-1', Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error(`Could not reach GitHub to find the engine (HTTP ${res.status}). Try again in a few minutes.`);
    for (const release of await res.json()) {
      const asset = (release.assets || []).find((a) => wanted.test(a.name));
      if (asset) return { version: release.tag_name, name: asset.name, url: asset.browser_download_url, size: asset.size };
    }
    throw new Error(`No ${variant} engine build for Windows ${arch} was found in the latest llama.cpp releases.`);
  }

  async install() {
    if (this.installing) return this.status();
    const variant = this.variant;
    this.installing = true;
    this.changed();
    const dir = this.dir(variant);
    const zip = path.join(paths.tempDir, `engine-${variant}.zip`);
    try {
      const asset = await this.latestAsset(variant);
      await this.downloads.start({ id: ENGINE_JOB, kind: 'engine', name: `Local engine (${asset.version})`, url: asset.url, dest: zip });
      await this.stop();
      await fsp.rm(dir, { recursive: true, force: true });
      await fsp.mkdir(dir, { recursive: true });
      try {
        await run('tar', ['-xf', zip, '-C', dir]);
      } catch {
        await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`]);
      }
      const exe = await findFile(dir, 'llama-server.exe');
      if (!exe) throw new Error('The engine archive did not contain llama-server.exe.');
      await fsp.writeFile(path.join(dir, 'maqi-engine.json'), JSON.stringify({ version: asset.version, variant, exe, installedAt: new Date().toISOString() }, null, 2));
      await fsp.rm(zip, { force: true });
      return this.status();
    } finally {
      this.installing = false;
      this.changed();
    }
  }

  // ---- run ---------------------------------------------------------------------

  settings() {
    const local = store.get().local;
    const hw = hardware.info();
    return {
      ctx: Number(local.contextSize) > 0 ? Number(local.contextSize) : hw.recommendedContext,
      threads: Number(local.threads) > 0 ? Number(local.threads) : hw.recommendedThreads,
    };
  }

  /** Starts (or reuses) the server for this model. Resolves to its base URL. */
  async ensure(modelPath) {
    const meta = this.meta();
    if (!meta) throw new Error('The local engine is not installed yet. Open Models > Local and press "Install engine".');
    if (!fs.existsSync(modelPath)) throw new Error('That model file no longer exists. Pick another model.');
    const { ctx, threads } = this.settings();
    const key = [meta.exe, modelPath, ctx, threads].join('|');
    if (this.current && this.current.key === key && this.state === 'ready') return this.baseUrl();
    if (this.starting && this.starting.key === key) return this.starting.promise;
    await this.stop();
    const promise = this.launch(meta, modelPath, ctx, threads, key);
    this.starting = { key, promise };
    try { return await promise; } finally { if (this.starting && this.starting.key === key) this.starting = null; }
  }

  baseUrl() { return `http://127.0.0.1:${this.current.port}/v1`; }

  async launch(meta, modelPath, ctx, threads, key) {
    const port = await freePort();
    const args = ['-m', modelPath, '--host', '127.0.0.1', '--port', String(port), '-c', String(ctx), '-t', String(threads), '-np', '1'];
    if (meta.variant === 'vulkan') args.push('-ngl', '99');
    this.logLines = [];
    this.log(`> llama-server ${args.join(' ')}`);
    this.state = 'starting';
    this.error = null;
    this.current = { key, modelPath, port, ctx, threads };
    this.changed();

    const child = spawn(meta.exe, args, { cwd: path.dirname(meta.exe), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    let exited = null;
    child.stdout.on('data', (d) => this.log(d));
    child.stderr.on('data', (d) => this.log(d));
    child.on('error', (err) => { exited = err.message; });
    child.on('exit', (code) => {
      exited = `exit code ${code}`;
      if (this.child === child) {
        this.child = null;
        const crashed = this.state === 'ready' && code !== 0 && code !== null;
        this.state = crashed ? 'error' : this.state === 'starting' ? 'error' : 'stopped';
        if (crashed) this.error = 'The local engine stopped unexpectedly (often not enough free memory).';
        if (this.state !== 'error') this.current = null;
        this.changed();
      }
    });

    const deadline = Date.now() + 240_000;
    while (Date.now() < deadline) {
      if (exited) break;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) {
          this.state = 'ready';
          this.changed();
          this.touch();
          return this.baseUrl();
        }
      } catch { /* still loading */ }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }

    const tail = this.logLines.slice(-6).join('\n');
    const reason = /alloc|memory|bad_alloc/i.test(tail)
      ? 'Not enough free memory to load this model. Close other apps or pick a smaller model.'
      : exited ? `The local engine could not start (${exited}).` : 'The model took too long to load.';
    if (this.child === child) { try { child.kill(); } catch { /* already gone */ } this.child = null; }
    this.state = 'error';
    this.error = reason;
    this.current = null;
    this.changed();
    const err = new Error(reason);
    err.detail = tail;
    throw err;
  }

  async stop() {
    clearTimeout(this.idleTimer);
    const child = this.child;
    this.child = null;
    this.current = null;
    if (child) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        try { child.kill(); } catch { resolve(); }
      });
    }
    if (this.state !== 'stopped') { this.state = 'stopped'; this.error = null; this.changed(); }
  }

  /** Synchronous kill for app shutdown. */
  killNow() {
    clearTimeout(this.idleTimer);
    if (this.child) { try { this.child.kill(); } catch { /* ignore */ } this.child = null; }
  }

  // ---- idle unload: frees RAM on low-memory PCs when the model is not in use ----

  begin() { this.busy++; clearTimeout(this.idleTimer); }
  end() { this.busy = Math.max(0, this.busy - 1); this.touch(); }

  touch() {
    clearTimeout(this.idleTimer);
    const minutes = Number(store.get().local.idleUnloadMinutes) || 0;
    if (!minutes || !this.child) return;
    this.idleTimer = setTimeout(() => { if (!this.busy) this.stop(); }, minutes * 60_000);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }
}

module.exports = { LlamaRuntime, ENGINE_JOB };
