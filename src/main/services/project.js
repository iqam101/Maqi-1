'use strict';
// What a connected project is made of: its languages (by file count), the
// frameworks its manifests name, and which toolchains this PC has installed.
// The agent is told this so it keeps writing in what is already there instead
// of switching language or reaching for a tool the PC does not have.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const ws = require('./workspace');

const LANGUAGES = {
  html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'SCSS', sass: 'Sass', less: 'Less',
  js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', jsx: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript',
  vue: 'Vue', svelte: 'Svelte', astro: 'Astro',
  py: 'Python', php: 'PHP', rb: 'Ruby', java: 'Java', kt: 'Kotlin', cs: 'C#', go: 'Go', rs: 'Rust',
  c: 'C', h: 'C', cpp: 'C++', cc: 'C++', hpp: 'C++', swift: 'Swift', dart: 'Dart', lua: 'Lua', r: 'R',
  sql: 'SQL', sh: 'Shell', ps1: 'PowerShell', bat: 'Batch', cmd: 'Batch',
};
// Named in prompts for a single file; data and text formats are not "languages" of a project.
const FILE_KINDS = { ...LANGUAGES, json: 'JSON', md: 'Markdown', yml: 'YAML', yaml: 'YAML', toml: 'TOML', xml: 'XML', svg: 'SVG', txt: 'plain text', ini: 'INI', env: 'env file' };

const NODE_PACKAGES = [
  ['next', 'Next.js'], ['nuxt', 'Nuxt'], ['react', 'React'], ['vue', 'Vue'], ['svelte', 'Svelte'], ['@angular/core', 'Angular'], ['astro', 'Astro'],
  ['express', 'Express'], ['fastify', 'Fastify'], ['@nestjs/core', 'NestJS'], ['electron', 'Electron'], ['vite', 'Vite'], ['webpack', 'webpack'],
  ['tailwindcss', 'Tailwind CSS'], ['bootstrap', 'Bootstrap'], ['jquery', 'jQuery'], ['three', 'three.js'], ['typescript', 'TypeScript'],
  ['jest', 'Jest'], ['vitest', 'Vitest'], ['mongoose', 'Mongoose'], ['prisma', 'Prisma'],
];
const PYTHON_PACKAGES = [['django', 'Django'], ['flask', 'Flask'], ['fastapi', 'FastAPI'], ['streamlit', 'Streamlit'], ['pandas', 'pandas'], ['numpy', 'NumPy'], ['torch', 'PyTorch'], ['pytest', 'pytest']];
const PHP_PACKAGES = [['laravel/framework', 'Laravel'], ['symfony/framework-bundle', 'Symfony'], ['slim/slim', 'Slim']];
// A file at the top of the project that names what it is built with.
const MARKERS = [
  ['go.mod', 'Go modules'], ['Cargo.toml', 'Cargo'], ['pom.xml', 'Maven'], ['build.gradle', 'Gradle'], ['build.gradle.kts', 'Gradle'],
  ['pubspec.yaml', 'Flutter'], ['Gemfile', 'Bundler'], ['wp-config.php', 'WordPress'], ['manage.py', 'Django'], ['artisan', 'Laravel'],
];

const COMMANDS = ['node', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'python', 'py', 'pip', 'git', 'php', 'composer', 'java', 'mvn', 'gradle', 'dotnet', 'go', 'cargo', 'ruby', 'gcc', 'flutter', 'docker'];

const extOf = (rel) => { const name = rel.split('/').pop(); return name.includes('.') ? name.split('.').pop().toLowerCase() : ''; };
const languageOf = (rel) => FILE_KINDS[extOf(String(rel))] || '';

let commandCache = null;

/** Which of the usual developer commands are on this PC's PATH. Looks at files only; runs nothing. */
function installedCommands() {
  if (commandCache && Date.now() - commandCache.at < 5 * 60_000) return commandCache.list;
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  const found = [];
  for (const name of COMMANDS) {
    let ok = false;
    for (const dir of dirs) {
      for (const ext of exts) {
        try {
          // Windows keeps empty "get it from the Store" stand-ins for python: size 0, not a real install.
          if (fs.statSync(path.join(dir, name + ext)).size > 0) { ok = true; break; }
        } catch { /* not here */ }
      }
      if (ok) break;
    }
    if (ok) found.push(name);
  }
  commandCache = { at: Date.now(), list: found };
  return found;
}

async function readSmall(root, rel) {
  try {
    const file = await ws.readText(root, rel, 256 * 1024);
    return file.binary ? '' : file.content;
  } catch { return ''; }
}

async function frameworks(root) {
  const out = new Set();
  let scripts = [];
  const pkgText = await readSmall(root, 'package.json');
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText);
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      for (const [name, label] of NODE_PACKAGES) if (name in deps) out.add(label);
      scripts = Object.keys(pkg.scripts || {}).slice(0, 8);
    } catch { /* not valid JSON: ignore */ }
  }
  const python = `${await readSmall(root, 'requirements.txt')}\n${await readSmall(root, 'pyproject.toml')}`.toLowerCase();
  for (const [name, label] of PYTHON_PACKAGES) if (new RegExp(`(^|[^\\w-])${name}([^\\w-]|$)`, 'm').test(python)) out.add(label);
  const composer = await readSmall(root, 'composer.json');
  for (const [name, label] of PHP_PACKAGES) if (composer.includes(`"${name}"`)) out.add(label);
  let top = [];
  try { top = await fsp.readdir(root); } catch { /* unreadable */ }
  for (const [file, label] of MARKERS) if (top.includes(file)) out.add(label);
  if (top.some((name) => /\.(csproj|sln)$/i.test(name))) out.add('.NET');
  return { frameworks: [...out], scripts };
}

const cache = new Map(); // root -> { at, value }

/**
 * @returns {Promise<{languages:Array<{name:string,files:number}>, frameworks:string[], scripts:string[], commands:string[], text:string}>}
 */
async function describe(root, { fresh = false } = {}) {
  const key = path.resolve(root);
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < 30_000) return hit.value;

  const counts = new Map();
  for await (const rel of ws.walk(root, '', { files: 4000 })) {
    const name = LANGUAGES[extOf(rel)];
    if (name) counts.set(name, (counts.get(name) || 0) + 1);
  }
  const languages = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, files]) => ({ name, files }));
  const built = await frameworks(root);
  const commands = installedCommands();

  const lines = [];
  lines.push(languages.length
    ? `Languages: ${languages.map((l) => `${l.name} (${l.files} file${l.files === 1 ? '' : 's'})`).join(', ')}`
    : 'Languages: no code files yet');
  if (built.frameworks.length) lines.push(`Built with: ${built.frameworks.join(', ')}`);
  if (built.scripts.length) lines.push(`Scripts in package.json: ${built.scripts.join(', ')}`);
  if (commands.length) lines.push(`Commands installed on this PC: ${commands.join(', ')}`);

  const value = { languages, frameworks: built.frameworks, scripts: built.scripts, commands, text: lines.join('\n') };
  cache.set(key, { at: Date.now(), value });
  return value;
}

module.exports = { describe, languageOf, installedCommands };
