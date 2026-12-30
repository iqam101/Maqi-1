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
// The script that starts the app, most complete first.
const MAIN_SCRIPTS = ['dev:all', 'dev:full', 'start:all', 'dev', 'start', 'serve', 'preview'];
// A script that starts the part the page talks to (its API, server or database).
const HELPER_SCRIPT = /^(?:(?:dev|start|serve)[:_-](?:api|server|backend|worker|workers|functions|db|database)|api|backend)$/;
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d+)?(?:\/[^\s"'<>)\]]*)?/i;
// A line that names only the port a server is on.
const PORT_ONLY = /\b(?:listening|listen|started|running|serving|server|available)\b[^\n]{0,60}?\bport(?:\(s\)|s)?[ :=]+(\d{4,5})\b/i;
const LISTEN_ONLY = /\b(?:listening|serving|running|started)\b[^\n]{0,40}?(?:0\.0\.0\.0|\[::\]|\*|\s):(\d{4,5})\b/i;
// Databases and the like say "listening on port ..." too; those are not pages.
const NOT_WEB_PORTS = new Set([1433, 1521, 3306, 5432, 5672, 6379, 9092, 11211, 27017]);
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
    if (!r) return { state: 'idle', root: '', kind: '', command: '', url: '', log: '', exitCode: null, parts: [] };
    // parts: what was started next to the main command, and whether each is still up.
    const parts = (r.helpers || []).map((p) => ({ command: p.command, name: p.name, state: p.state, exitCode: p.exitCode }));
    return { state: r.state, root: r.root, kind: r.kind, command: r.command, url: r.url, log: r.log.join('\n'), exitCode: r.exitCode == null ? null : r.exitCode, startedAt: r.startedAt, parts };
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

    const readJson = async (rel) => { try { return JSON.parse(await fsp.readFile(path.join(root, rel), 'utf8')); } catch { return null; } };
    const noNode = has('npm') ? {} : { missing: 'Node.js is not installed on this PC. Get it from nodejs.org, then restart Maqi 1.' };
    const python = has('python') ? 'python' : 'py';
    const noPython = has('python') || has('py') ? {} : { missing: 'Python is not installed on this PC. Get it from python.org, then restart Maqi 1.' };
    // The package manager a folder was set up with (by its lock file), if it is installed; npm otherwise.
    const managerOf = (dir) => {
      const lock = (file) => exists(path.posix.join(dir, file));
      if (lock('pnpm-lock.yaml') && has('pnpm')) return 'pnpm';
      if (lock('yarn.lock') && has('yarn')) return 'yarn';
      if ((lock('bun.lockb') || lock('bun.lock')) && has('bun')) return 'bun';
      return 'npm';
    };
    const runWith = (dir) => { const pm = managerOf(dir); return (name) => (pm === 'npm' && name === 'start' ? 'npm start' : `${pm} run ${name}`); };

    /** The package.json scripts of one folder ('' is the project root) as ways to run it. */
    const fromPackage = async (dir) => {
      const pkg = await readJson(path.posix.join(dir, 'package.json'));
      if (!pkg || !pkg.scripts) return false;
      const scripts = pkg.scripts;
      const name = MAIN_SCRIPTS.find((s) => scripts[s]);
      if (!name) return false;
      const pm = managerOf(dir);
      const npmRun = runWith(dir);
      const into = dir ? `cd ${dir}; ` : '';
      const where = dir ? ` in ${dir}` : '';
      // A page that talks to its own API needs both parts running. A script
      // that already starts several things itself needs no help.
      const alone = /\b(concurrently|npm-run-all|run-p|run-s|turbo|nx)\b|&&?\s*(npm|yarn|pnpm) /.test(String(scripts[name]));
      const helpers = alone || /:(all|full)$/.test(name) ? [] : Object.keys(scripts).filter((s) => s !== name && HELPER_SCRIPT.test(s));
      if (helpers.length) {
        options.push({
          kind: 'command',
          command: into + npmRun(name),
          companions: helpers.map((s) => into + npmRun(s)),
          label: `Start every part${where} (${[name, ...helpers].join(' + ')})`,
          detail: `Runs "${name}" for the page and, next to it, ${helpers.map((s) => `"${s}"`).join(' and ')} from package.json, which the page needs to work.`,
          ...noNode,
        });
      }
      options.push({
        kind: 'command',
        command: into + npmRun(name),
        label: helpers.length ? `Start only the page${where} (${name})` : `Start it with ${pm}${where} (${name})`,
        detail: `Runs "${String(scripts[name]).slice(0, 80)}" from package.json${where}.`,
        ...noNode,
      });
      const needs = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }).length > 0;
      if (needs && !install && !exists(path.posix.join(dir, 'node_modules')) && has('npm')) install = { command: `${into}${pm} install`, reason: `The packages this project needs are not downloaded yet${where}.` };
      return true;
    };

    const top = fs.readdirSync(root);
    const head = (rel) => fsp.readFile(path.join(root, rel), 'utf8').then((t) => t.slice(0, 40000), () => '');
    const need = (name, what, where) => (has(name) ? {} : { missing: `${what} is not installed on this PC.${where ? ` Get it from ${where}, then restart Maqi 1.` : ''}` });
    const add = (command, label, detail, extra = {}) => options.push({ kind: 'command', command, label, detail: detail || `Runs ${command}.`, ...extra });
    // Programs that run and end by themselves (a script, a console tool). They come after
    // the HTML pages, and the app does not wait long for a web address from them.
    const plain = [];
    const script = (command, label, extra = {}) => plain.push({ kind: 'command', command, label, detail: `Runs ${command} and shows what it prints.`, waitMs: 20000, ...extra });

    // A start file the project's author wrote says exactly how to run it.
    const launcher = ['start.bat', 'run.bat', 'start.cmd', 'run.cmd', 'start.ps1', 'run.ps1'].find(exists);

    const rootPkg = await fromPackage('');
    if (launcher) add(`.\\${launcher}`, `Start it with ${launcher}`, `Runs the project's own ${launcher}.`);

    // ---- Python ----
    if (exists('manage.py')) add(`${python} manage.py runserver`, 'Start the Django server', 'Runs manage.py runserver.', noPython);
    const pyFiles = ['app.py', 'main.py', 'server.py', 'api.py', 'run.py', 'wsgi.py', 'asgi.py', '__main__.py', ...top.filter((f) => f.endsWith('.py'))].filter((f, i, all) => all.indexOf(f) === i && exists(f));
    let pyServer = false;
    for (const file of pyFiles.slice(0, 12)) {
      const text = await head(file);
      const mod = file.replace(/\.py$/, '');
      const fast = /^\s*(\w+)\s*=\s*(?:FastAPI|Starlette|Litestar)\(/m.exec(text);
      if (/\.run\(|uvicorn\.run|serve_forever|web\.run_app|\.launch\(|app\.run_server\(/.test(text)) add(`${python} ${file}`, `Start it with Python (${file})`, `Runs ${file}, which starts its own server.`, noPython);
      else if (fast) add(`${python} -m uvicorn ${mod}:${fast[1]} --reload --port {port}`, `Start the ${file} web API`, `Serves "${fast[1]}" from ${file} with uvicorn.`, noPython);
      else if (/^\s*\w+\s*=\s*Flask\(/m.test(text)) add(`${python} -m flask --app ${mod} run --port {port}`, `Start the Flask app (${file})`, `Runs flask with ${file}.`, noPython);
      else if (/^\s*(?:import streamlit|from streamlit)/m.test(text)) add(`${python} -m streamlit run ${file} --server.headless true --server.port {port}`, `Start the Streamlit app (${file})`, `Runs streamlit with ${file}.`, noPython);
      else continue;
      pyServer = true;
      break;
    }
    if (!pyServer && !exists('manage.py')) {
      const main = ['main.py', 'app.py', 'run.py', '__main__.py'].find(exists) || (pyFiles.length === 1 ? pyFiles[0] : '');
      if (main) script(`${python} ${main}`, `Run it with Python (${main})`, noPython);
    }

    // ---- PHP, Ruby ----
    if (exists('artisan')) add('php artisan serve', 'Start the Laravel server', 'Runs php artisan serve.', need('php', 'PHP', 'php.net'));
    if (exists('index.php') || exists('public/index.php')) add(`php -S 127.0.0.1:{port}${exists('index.php') ? '' : ' -t public'}`, 'Start PHP\'s built-in server', 'Serves this folder with php -S.', need('php', 'PHP', 'php.net'));
    if (exists('bin/rails') || (exists('Gemfile') && /^\s*gem ['"]rails['"]/m.test(await head('Gemfile')))) add('bundle exec rails server', 'Start the Rails server', 'Runs rails server.', need('ruby', 'Ruby', 'rubyinstaller.org'));
    else if (exists('config.ru')) add('bundle exec rackup -p {port}', 'Start the Ruby web app', 'Runs rackup with config.ru.', need('ruby', 'Ruby', 'rubyinstaller.org'));
    else { const rb = ['main.rb', 'app.rb'].find(exists); if (rb) script(`ruby ${rb}`, `Run it with Ruby (${rb})`, need('ruby', 'Ruby', 'rubyinstaller.org')); }

    // ---- .NET, Go, Rust, Java ----
    const noDotnet = need('dotnet', 'The .NET SDK', 'dotnet.microsoft.com');
    if (top.some((f) => /\.(csproj|fsproj|vbproj)$/i.test(f))) add('dotnet run', 'Start it with .NET', 'Runs dotnet run.', noDotnet);
    else if (top.some((f) => /\.sln$/i.test(f))) {
      const inside = (await ws.findFiles(root, '*.csproj', 8)).filter((f) => !/test/i.test(f))[0];
      if (inside) add(`dotnet run --project "${inside}"`, 'Start it with .NET', `Runs ${inside}.`, noDotnet);
    }
    const noGo = need('go', 'Go', 'go.dev');
    if (exists('go.mod')) {
      const cmd = exists('main.go') ? '.' : (await ws.findFiles(root, 'main.go', 6)).map((f) => `./${path.posix.dirname(f)}`)[0];
      if (cmd) add(`go run ${cmd}`, 'Start it with Go', `Builds and runs ${cmd === '.' ? 'main.go' : cmd}.`, noGo);
    } else if (exists('main.go')) script('go run main.go', 'Run it with Go (main.go)', noGo);
    if (exists('Cargo.toml')) add('cargo run', 'Start it with Rust (cargo)', 'Builds and runs the project with cargo run.', need('cargo', 'Rust', 'rustup.rs'));
    if (exists('pom.xml')) {
      const mvn = exists('mvnw.cmd') ? '.\\mvnw.cmd' : 'mvn';
      const boot = /spring-boot/.test(await head('pom.xml'));
      add(`${mvn} ${boot ? 'spring-boot:run' : 'compile exec:java'}`, boot ? 'Start the Spring Boot app' : 'Start it with Maven', `Runs ${boot ? 'spring-boot:run' : 'exec:java'} with Maven.`,
        !has('java') ? need('java', 'Java', 'adoptium.net') : mvn === 'mvn' ? need('mvn', 'Maven', 'maven.apache.org') : {});
    } else if (exists('build.gradle') || exists('build.gradle.kts')) {
      const gradle = exists('gradlew.bat') ? '.\\gradlew.bat' : 'gradle';
      const boot = /org\.springframework\.boot/.test(await head(exists('build.gradle') ? 'build.gradle' : 'build.gradle.kts'));
      add(`${gradle} ${boot ? 'bootRun' : 'run'}`, boot ? 'Start the Spring Boot app' : 'Start it with Gradle', `Runs the ${boot ? 'bootRun' : 'run'} task.`,
        !has('java') ? need('java', 'Java', 'adoptium.net') : gradle === 'gradle' ? need('gradle', 'Gradle', 'gradle.org') : {});
    } else { const java = ['Main.java', 'App.java'].find(exists); if (java) script(`java ${java}`, `Run it with Java (${java})`, need('java', 'Java', 'adoptium.net')); }

    // ---- Deno, Flutter, C and C++ ----
    const deno = (await readJson('deno.json')) || (exists('deno.jsonc') ? {} : null);
    if (deno) {
      const task = ['dev', 'start', 'serve'].find((t) => deno.tasks && deno.tasks[t]);
      const file = ['main.ts', 'server.ts', 'mod.ts', 'main.js'].find(exists);
      if (task) add(`deno task ${task}`, `Start it with Deno (${task})`, '', need('deno', 'Deno', 'deno.com'));
      else if (file) add(`deno run -A ${file}`, `Start it with Deno (${file})`, '', need('deno', 'Deno', 'deno.com'));
    }
    if (exists('pubspec.yaml') && /^\s*flutter:/m.test(await head('pubspec.yaml'))) add('flutter run -d web-server --web-port {port}', 'Start the Flutter app in the browser', 'Runs the app as a web page.', need('flutter', 'Flutter', 'flutter.dev'));
    const c = ['main.c', 'main.cpp'].find(exists);
    if (c && !exists('CMakeLists.txt')) script(`${c.endsWith('.c') ? 'gcc' : 'g++'} ${c} -o main.exe; if ($?) { .\\main.exe }`, `Build and run ${c}`, need('gcc', 'A C/C++ compiler (gcc)', 'winlibs.com'));

    if (!rootPkg) {
      // No start script at the top: a plain Node file, or the app sits one folder down.
      const pkg = await readJson('package.json');
      const main = [pkg && pkg.main, 'server.js', 'app.js', 'index.js', 'main.js'].find((f) => typeof f === 'string' && /\.[cm]?js$/.test(f) && exists(f));
      if (main && (pkg || !options.length)) {
        if (pkg || /\.listen\(/.test(await head(main))) add(`node ${main}`, `Start it with Node (${main})`, `Runs ${main}.`, noNode);
        else script(`node ${main}`, `Run it with Node (${main})`, noNode);
      }
      // The page sits one folder down (frontend/, client/ ...). What it talks to is the
      // server found above at the top, or lives in its own folder (backend/, server/, api/).
      const servers = options.length;
      const front = ['frontend', 'client', 'web', 'app', 'ui', 'site', 'www'].find((dir) => exists(`${dir}/package.json`));
      if (front && await fromPackage(front)) {
        const pages = options.splice(servers);
        const page = pages.find((o) => !o.companions);
        let api = options[0] && !options[0].missing ? { command: options[0].command, name: 'the server in the main folder' } : null;
        for (const dir of api ? [] : ['backend', 'server', 'api']) {
          const pkg2 = await readJson(`${dir}/package.json`);
          const name = pkg2 && pkg2.scripts && ['dev', 'start', 'serve'].find((s) => pkg2.scripts[s]);
          if (name) api = { command: `cd ${dir}; ${runWith(dir)(name)}`, name: `"${name}" in ${dir}` };
          else if (exists(`${dir}/manage.py`)) api = { command: `cd ${dir}; ${python} manage.py runserver`, name: `the Django server in ${dir}` };
          else { const py = ['main.py', 'app.py', 'server.py'].find((f) => exists(`${dir}/${f}`)); if (py) api = { command: `cd ${dir}; ${python} ${py}`, name: `${py} in ${dir}` }; }
          if (api) break;
        }
        const both = api && page ? [{ ...page, companions: [...(page.companions || []), api.command], label: `Start every part (${front} + its server)`, detail: `Runs the page in ${front} and, next to it, ${api.name}.` }] : [];
        options.unshift(...both, ...pages);
      }
    }
    if (exists('docker-compose.yml') || exists('docker-compose.yaml') || exists('compose.yml') || exists('compose.yaml')) add('docker compose up', 'Start it with Docker Compose', 'Runs docker compose up.', need('docker', 'Docker', 'docker.com'));

    let entry = ['index.html', 'public/index.html', 'src/index.html', 'dist/index.html', 'build/index.html'].find(exists);
    if (!entry) entry = (await ws.findFiles(root, '*.html', 1))[0];
    if (entry) {
      const option = { kind: 'static', entry, label: 'Open the HTML pages', detail: `Shows ${entry} and the files next to it. Nothing is installed or built.` };
      // Next to a start command, an index.html is usually that server's template, so the command comes first.
      if (options.length) options.push(option); else options.unshift(option);
    }
    options.push(...plain);
    return { options, install };
  }

  /**
   * Starts serving or running. Stops whatever was running before.
   * `companions` are commands started next to the main one (the page's API,
   * for example); their output is shown with their name in front.
   */
  async start({ root, kind, command, entry, companions }) {
    await this.stop();
    const rel = String(entry || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (kind === 'static') ws.resolveInside(root, rel || '.');
    const run = { root, kind, command: '', url: '', state: 'starting', log: [], exitCode: null, startedAt: Date.now(), helpers: [] };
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
    const shell = (text) => spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', text], { cwd: root, windowsHide: true, env });

    // A part started next to the page keeps its usual port, since that is where the page looks for it.
    const usualPort = (c) => String(c || '').replace(/ (?:--port|--web-port|--server\.port|-p) \{port\}/g, '').replace(/\{port\}/g, '8000').trim();
    for (const extra of (Array.isArray(companions) ? companions : []).map(usualPort).filter(Boolean).slice(0, 4)) {
      // "npm run dev:api" is shown as dev:api, "cd backend; npm run dev" as backend.
      const name = ((/^cd ([^;]+);/.exec(extra) || [])[1] || extra.replace(/^.*\b(?:npm|pnpm|yarn|bun) (?:run )?/, '')).slice(0, 24);
      const helper = { command: extra, name, state: 'running', exitCode: null, child: shell(extra) };
      run.helpers.push(helper);
      run.log.push(`> ${extra}`);
      let rest = '';
      const say = (chunk) => {
        if (this.run !== run) return;
        rest += String(chunk).replace(ANSI, '').replace(/\r\n?/g, '\n');
        const lines = rest.split('\n');
        rest = lines.pop();
        // Its address is not the page's, so it is shown but never taken as the address to open.
        for (const text of lines) if (text.trim()) run.log.push(`[${name}] ${text}`);
        if (run.log.length > MAX_LOG_LINES) run.log.splice(0, run.log.length - MAX_LOG_LINES);
        this.notify();
      };
      helper.child.stdout.on('data', say);
      helper.child.stderr.on('data', say);
      helper.child.on('error', (err) => { helper.state = 'failed'; if (this.run === run) { run.log.push(`[${name}] Could not start: ${err.message}`); this.notify(true); } });
      helper.child.on('close', (code) => {
        helper.child = null;
        helper.exitCode = code;
        helper.state = run.stopping || code === 0 ? 'stopped' : 'failed';
        if (this.run !== run || run.stopping) return;
        if (rest.trim()) run.log.push(`[${name}] ${rest}`);
        run.log.push(`[${name}] ${code === 0 ? 'Finished.' : `Stopped with exit code ${code}.`}`);
        this.notify(true);
      });
    }

    const child = shell(line);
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
      // The page is gone, so the parts started next to it have nothing left to serve.
      if (!run.stopping) { run.stopping = true; this.killHelpers(run); }
      this.notify(true);
    });
    this.notify(true);
    return this.status();
  }

  killHelpers(run) {
    for (const helper of run.helpers || []) {
      if (!helper.child) continue;
      try { spawn('taskkill', ['/pid', String(helper.child.pid), '/T', '/F'], { windowsHide: true, detached: true, stdio: 'ignore' }).unref(); } catch { helper.child.kill(); }
    }
  }

  /**
   * Starts the project and waits until it is up, has failed or ended, or
   * `waitMs` has passed (some projects never print an address). The wait is
   * long because npm alone can take 15 seconds to start on a slow or busy PC;
   * it ends the moment the address is printed.
   */
  async startAndWait({ root, kind, command, entry, companions, signal, waitMs = 90000 }) {
    const first = await this.start({ root, kind, command, entry, companions });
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
    if (m) {
      run.url = m[0].replace(/[.,;:]+$/, '').replace(/\/\/(0\.0\.0\.0|\[::1?\])/, '//localhost');
      run.state = 'running';
      return;
    }
    // Many servers (Spring Boot, Go, Express) only name a port: "Tomcat started on port 8080", "listening on :3000".
    const p = PORT_ONLY.exec(text) || LISTEN_ONLY.exec(text);
    const port = p ? Number(p[1]) : 0;
    if (port >= 1024 && port <= 65535 && !NOT_WEB_PORTS.has(port)) {
      run.url = `http://localhost:${port}/`;
      run.state = 'running';
    }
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
    this.killHelpers(run);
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
    this.killHelpers(run);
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
