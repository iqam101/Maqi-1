'use strict';
// Running a project on this PC so its pages can be looked at: a small static
// file server for plain HTML sites, and a runner for the project's own start
// command (npm run dev, php -S, ...). One project runs at a time. Everything
// listens on 127.0.0.1 only, so nothing is reachable from the network.
const fs = require('fs');
const fsp = fs.promises;
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const ws = require('./workspace');
const project = require('./project');

const MIME = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav',
  pdf: 'application/pdf', wasm: 'application/wasm', webmanifest: 'application/manifest+json',
};
const MAX_LOG_LINES = 400;
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d+)?(?:\/[^\s"'<>)\]]*)?/i;
// Colour and cursor codes that terminals understand and a log view does not.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;

const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const page = (title, body) => `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title><body style="font:15px system-ui;margin:40px;color:#333"><h2>${escapeHtml(title)}</h2>${body}</body>`;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}

/** Serves the files of one folder. Resolves once it is listening. */
function serveFolder(root) {
  const server = http.createServer(async (req, res) => {
    const send = (status, type, body) => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(req.method === 'HEAD' ? undefined : body); };
    try {
      // Only this PC, by its local name: a page elsewhere cannot use the server through a made-up host name.
      const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
      if (!['127.0.0.1', 'localhost'].includes(host)) return send(403, 'text/plain', 'Forbidden');
      if (!['GET', 'HEAD'].includes(req.method)) return send(405, 'text/plain', 'Method not allowed');
      let rel = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname).replace(/^\/+/, '');
      let file = ws.resolveInside(root, rel || '.');
      let stat = await fsp.stat(file).catch(() => null);
      if (stat && stat.isDirectory()) {
        const index = path.join(file, 'index.html');
        if (fs.existsSync(index)) { file = index; stat = await fsp.stat(index); }
        else {
          const entries = (await ws.listDir(root, rel)).filter((e) => !e.heavy);
          const links = entries.map((e) => `<li><a href="/${encodeURI(e.rel)}${e.type === 'dir' ? '/' : ''}">${escapeHtml(e.name)}${e.type === 'dir' ? '/' : ''}</a></li>`).join('');
          return send(200, MIME.html, page(`Files in /${rel}`, `<p>This folder has no index.html. Pick a file:</p><ul>${links || '<li>(empty)</li>'}</ul>`));
        }
      }
      if (!stat && rel && !path.extname(rel) && fs.existsSync(`${file}.html`)) { file = `${file}.html`; stat = await fsp.stat(file); }
      if (!stat) return send(404, MIME.html, page('Page not found', `<p>There is no file at <code>/${escapeHtml(rel)}</code> in this project.</p>`));
      const type = MIME[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Cache-Control': 'no-store' });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
    } catch (err) {
      if (/outside the project/.test(err.message)) send(403, 'text/plain', 'Forbidden'); else send(500, 'text/plain', err.message);
    }
    return undefined;
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

class ProjectRunner extends EventEmitter {
  constructor() {
    super();
    this.run = null; // { root, kind, command, url, state, log[], child?, server?, exitCode?, startedAt }
    this.timer = null;
  }

  status() {
    const r = this.run;
    if (!r) return { state: 'idle', root: '', kind: '', command: '', url: '', log: '', exitCode: null };
    return { state: r.state, root: r.root, kind: r.kind, command: r.command, url: r.url, log: r.log.join('\n'), exitCode: r.exitCode == null ? null : r.exitCode, startedAt: r.startedAt };
  }

  notify(now = false) {
    if (now) { if (this.timer) { clearTimeout(this.timer); this.timer = null; } this.emit('update', this.status()); return; }
    if (!this.timer) this.timer = setTimeout(() => { this.timer = null; this.emit('update', this.status()); }, 200);
  }

  /**
   * Ways this project can be run, best first.
   * @returns {Promise<{options: Array<{kind:string, label:string, detail:string, command?:string, entry?:string, missing?:string}>, install: {command:string, reason:string}|null}>}
   */
  async suggest(root) {
    const options = [];
    let install = null;
    const commands = project.installedCommands();
    const has = (name) => commands.includes(name);
    const exists = (rel) => fs.existsSync(path.join(root, rel));

    let pkg = null;
    try { pkg = JSON.parse(await fsp.readFile(path.join(root, 'package.json'), 'utf8')); } catch { /* no package.json */ }
    if (pkg && pkg.scripts) {
      const name = ['dev', 'start', 'serve', 'preview'].find((s) => pkg.scripts[s]);
      if (name) {
        options.push({
          kind: 'command',
          command: name === 'start' ? 'npm start' : `npm run ${name}`,
          label: `Start it with npm (${name})`,
          detail: `Runs "${String(pkg.scripts[name]).slice(0, 80)}" from package.json.`,
          ...(has('npm') ? {} : { missing: 'Node.js is not installed on this PC. Get it from nodejs.org, then restart Maqi 1.' }),
        });
        const needs = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }).length > 0;
        if (needs && !exists('node_modules') && has('npm')) install = { command: 'npm install', reason: 'The packages this project needs are not downloaded yet.' };
      }
    }
    if (exists('manage.py')) options.push({ kind: 'command', command: `${has('python') ? 'python' : 'py'} manage.py runserver`, label: 'Start the Django server', detail: 'Runs manage.py runserver.', ...(has('python') || has('py') ? {} : { missing: 'Python is not installed on this PC.' }) });
    if (exists('index.php')) options.push({ kind: 'command', command: 'php -S 127.0.0.1:{port}', label: 'Start PHP\'s built-in server', detail: 'Serves this folder with php -S.', ...(has('php') ? {} : { missing: 'PHP is not installed on this PC.' }) });

    let entry = ['index.html', 'public/index.html', 'src/index.html', 'dist/index.html', 'build/index.html'].find(exists);
    if (!entry) entry = (await ws.findFiles(root, '*.html', 1))[0];
    if (entry) {
      const option = { kind: 'static', entry, label: 'Open the HTML pages', detail: `Shows ${entry} and the files next to it. Nothing is installed or built.` };
      // Next to a start command, an index.html is usually that server's template, so the command comes first.
      if (options.length) options.push(option); else options.unshift(option);
    }
    return { options, install };
  }

  /** Starts serving or running. Stops whatever was running before. */
  async start({ root, kind, command, entry }) {
    await this.stop();
    const rel = String(entry || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (kind === 'static') ws.resolveInside(root, rel || '.');
    const run = { root, kind, command: '', url: '', state: 'starting', log: [], exitCode: null, startedAt: Date.now() };
    this.run = run;

    if (kind === 'static') {
      const { server, port } = await serveFolder(root);
      run.server = server;
      run.url = `http://127.0.0.1:${port}/${rel === 'index.html' ? '' : encodeURI(rel)}`;
      run.state = 'running';
      run.log.push(`Serving ${root}`, `at ${run.url}`);
      this.notify(true);
      return this.status();
    }

    let line = String(command || '').trim();
    if (!line) { this.run = null; throw new Error('Type the command that starts this project, for example: npm run dev'); }
    if (line.includes('{port}')) line = line.replace(/\{port\}/g, String(await freePort()));
    run.command = line;
    run.log.push(`> ${line}`);
    // BROWSER=none: some dev servers open a browser window by themselves; the page is shown here instead.
    const env = { ...process.env, BROWSER: 'none', FORCE_COLOR: '0', NO_COLOR: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', line], { cwd: root, windowsHide: true, env });
    run.child = child;
    let partial = '';
    const onData = (chunk) => {
      if (this.run !== run) return;
      partial += String(chunk).replace(ANSI, '').replace(/\r\n?/g, '\n');
      const lines = partial.split('\n');
      partial = lines.pop();
      for (const text of lines) {
        run.log.push(text);
        if (!run.url) this.findUrl(run, text);
      }
      if (run.log.length > MAX_LOG_LINES) run.log.splice(0, run.log.length - MAX_LOG_LINES);
      this.notify();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => {
      if (this.run !== run) return;
      run.state = 'failed';
      run.log.push(`Could not start: ${err.message}`);
      this.notify(true);
    });
    child.on('close', (code) => {
      if (this.run !== run) return;
      if (partial) { run.log.push(partial); if (!run.url) this.findUrl(run, partial); }
      run.exitCode = code;
      run.child = null;
      run.state = run.stopping || code === 0 ? 'stopped' : 'failed';
      run.log.push(run.stopping ? 'Stopped.' : `Finished with exit code ${code}.`);
      this.notify(true);
    });
    this.notify(true);
    return this.status();
  }

  /**
   * Starts the project and waits until it is up, has failed or ended, or
   * `waitMs` has passed (some projects never print an address).
   */
  async startAndWait({ root, kind, command, entry, signal, waitMs = 25000 }) {
    const first = await this.start({ root, kind, command, entry });
    if (first.state !== 'starting') return first;
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.off('update', onUpdate);
        if (signal) signal.removeEventListener('abort', finish);
        resolve(this.status());
      };
      const onUpdate = (s) => { if (s.state !== 'starting') finish(); };
      const timer = setTimeout(finish, waitMs);
      this.on('update', onUpdate);
      if (signal) signal.addEventListener('abort', finish, { once: true });
    });
  }

  findUrl(run, text) {
    const m = LOCAL_URL.exec(text);
    if (!m) return;
    run.url = m[0].replace(/[.,;:]+$/, '').replace(/\/\/(0\.0\.0\.0|\[::1?\])/, '//localhost');
    run.state = 'running';
  }

  /** The address was typed by the user because the command did not print one. */
  setUrl(url) {
    if (!this.run) return this.status();
    const m = LOCAL_URL.exec(String(url || ''));
    if (!m || m.index !== 0) throw new Error('Only pages on this PC can be shown here, for example http://localhost:3000');
    this.run.url = m[0];
    if (this.run.state === 'starting') this.run.state = 'running';
    this.notify(true);
    return this.status();
  }

  async stop() {
    const run = this.run;
    if (!run) return;
    run.stopping = true;
    if (run.server) {
      if (run.server.closeAllConnections) run.server.closeAllConnections();
      await new Promise((resolve) => run.server.close(() => resolve()));
      run.server = null;
      run.state = 'stopped';
    }
    if (run.child) {
      const child = run.child;
      await new Promise((resolve) => {
        // A busy PC can take a while to end a process tree; the close event is what counts.
        const done = setTimeout(resolve, 15000);
        child.once('close', () => { clearTimeout(done); resolve(); });
        // The command runs inside PowerShell; /T ends the server it started as well.
        try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch { child.kill(); }
      });
      if (run.child) { run.log.push('Still shutting down…'); run.state = 'stopped'; }
    }
    this.notify(true);
  }

  /** For app shutdown: no waiting. */
  killNow() {
    const run = this.run;
    if (!run) return;
    run.stopping = true;
    if (run.server) { try { if (run.server.closeAllConnections) run.server.closeAllConnections(); run.server.close(); } catch { /* already closed */ } }
    if (run.child) { try { spawn('taskkill', ['/pid', String(run.child.pid), '/T', '/F'], { windowsHide: true, detached: true, stdio: 'ignore' }).unref(); } catch { /* gone */ } }
  }
}

/**
 * Asks a page on this PC whether it answers. A server that has just printed
 * its address may need a moment, so a refused connection is tried again.
 * @returns {Promise<{ok:boolean, status:number, title:string, error:string}>}
 */
async function probe(url, { tries = 4, signal } = {}) {
  if (!LOCAL_URL.test(String(url || ''))) return { ok: false, status: 0, title: '', error: 'Not a page on this PC.' };
  let error = '';
  for (let i = 0; i < tries; i++) {
    if (signal && signal.aborted) break;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(6000), redirect: 'follow', headers: { Accept: 'text/html,*/*' } });
      const body = (await res.text()).slice(0, 200000);
      const title = /<title[^>]*>([^<]*)<\/title>/i.exec(body);
      return { ok: res.ok, status: res.status, title: title ? title[1].trim().replace(/\s+/g, ' ').slice(0, 120) : '', error: '' };
    } catch (err) {
      error = (err.cause && err.cause.code) || err.name || 'no answer';
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  return { ok: false, status: 0, title: '', error };
}

module.exports = { ProjectRunner, serveFolder, probe };
