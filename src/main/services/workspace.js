'use strict';
// Read/write/search inside a connected project folder. Every path that comes
// from the model or the UI goes through resolveInside() so nothing can touch
// files outside the folder the user connected.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', '.next', '.nuxt', '__pycache__',
  '.venv', 'venv', 'target', '.idea', '.vs', 'coverage', '.cache', '.gradle',
]);
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

function resolveInside(root, rel) {
  if (!root) throw new Error('No project folder is connected.');
  const target = path.resolve(root, rel == null || rel === '' ? '.' : String(rel));
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error(`Path is outside the project folder: ${rel}`);
  }
  return target;
}

const toRel = (root, abs) => path.relative(root, abs).split(path.sep).join('/');

function looksBinary(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) if (buf[i] === 0) return true;
  return false;
}

async function listDir(root, rel = '') {
  const dir = resolveInside(root, rel);
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (e.name === '.git') continue;
    const abs = path.join(dir, e.name);
    const isDir = e.isDirectory();
    let size = 0;
    if (!isDir) { try { size = (await fsp.stat(abs)).size; } catch { /* unreadable */ } }
    out.push({ name: e.name, rel: toRel(root, abs), type: isDir ? 'dir' : 'file', size, heavy: isDir && IGNORE_DIRS.has(e.name) });
  }
  out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) : a.type === 'dir' ? -1 : 1));
  return out;
}

async function readText(root, rel, maxBytes = MAX_TEXT_BYTES) {
  const file = resolveInside(root, rel);
  const stat = await fsp.stat(file);
  if (stat.isDirectory()) throw new Error(`${rel} is a folder, not a file.`);
  const handle = await fsp.open(file, 'r');
  try {
    const size = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(size);
    await handle.read(buf, 0, size, 0);
    if (looksBinary(buf)) return { binary: true, size: stat.size, content: '', truncated: false };
    // A UTF-8 byte-order mark is invisible noise to a model or an editor; writeText puts it back.
    return { binary: false, size: stat.size, content: buf.toString('utf8').replace(/^\uFEFF/, ''), truncated: stat.size > maxBytes };
  } finally {
    await handle.close();
  }
}

async function hasBom(file) {
  let handle;
  try {
    handle = await fsp.open(file, 'r');
    const head = Buffer.alloc(3);
    const { bytesRead } = await handle.read(head, 0, 3, 0);
    return bytesRead === 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf;
  } catch {
    return false; // new file
  } finally {
    if (handle) await handle.close();
  }
}

async function writeText(root, rel, content) {
  const file = resolveInside(root, rel);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  let text = String(content);
  if (!text.startsWith('\uFEFF') && await hasBom(file)) text = `\uFEFF${text}`;
  await fsp.writeFile(file, text, 'utf8');
  return { rel: toRel(root, file), bytes: Buffer.byteLength(text) };
}

async function remove(root, rel) {
  const file = resolveInside(root, rel);
  if (file === path.resolve(root)) throw new Error('Refusing to delete the project folder itself.');
  await fsp.rm(file, { recursive: false });
}

async function exists(root, rel) {
  try { await fsp.access(resolveInside(root, rel)); return true; } catch { return false; }
}

/** Depth-first walk that skips dependency/build folders. */
async function* walk(root, rel = '', limit = { files: 6000 }) {
  let entries;
  try { entries = await fsp.readdir(resolveInside(root, rel), { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (limit.files <= 0) return;
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (IGNORE_DIRS.has(e.name)) continue;
      yield* walk(root, childRel, limit);
    } else if (e.isFile()) {
      limit.files--;
      yield childRel;
    }
  }
}

function globToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*').replace(/\?/g, '.');
  return new RegExp(escaped, 'i');
}

async function findFiles(root, pattern, max = 80) {
  const re = globToRegExp(pattern || '*');
  const out = [];
  for await (const rel of walk(root)) {
    if (re.test(rel)) { out.push(rel); if (out.length >= max) break; }
  }
  return out;
}

async function searchText(root, query, { rel = '', regex = false, caseSensitive = false, max = 60 } = {}) {
  if (!query) throw new Error('search needs a query.');
  let re;
  try {
    re = new RegExp(regex ? query : String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? '' : 'i');
  } catch (err) {
    throw new Error(`Invalid search pattern: ${err.message}`);
  }
  const hits = [];
  for await (const file of walk(root, rel.replace(/\\/g, '/').replace(/\/$/, ''))) {
    let stat;
    try { stat = await fsp.stat(resolveInside(root, file)); } catch { continue; }
    if (stat.size > 1024 * 1024) continue;
    let buf;
    try { buf = await fsp.readFile(resolveInside(root, file)); } catch { continue; }
    if (looksBinary(buf)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        hits.push({ file, line: i + 1, text: lines[i].trim().slice(0, 200) });
        if (hits.length >= max) return { hits, truncated: true };
      }
    }
  }
  return { hits, truncated: false };
}

/** Short tree for the system prompt so the model knows the project layout. */
async function overview(root, maxEntries = 70) {
  const lines = [];
  const visit = async (rel, depth) => {
    if (lines.length >= maxEntries) return;
    let entries;
    try { entries = await listDir(root, rel); } catch { return; }
    for (const e of entries) {
      if (lines.length >= maxEntries) { lines.push('  '.repeat(depth) + '...'); return; }
      lines.push('  '.repeat(depth) + e.name + (e.type === 'dir' ? '/' : ''));
      if (e.type === 'dir' && !e.heavy && depth < 1) await visit(e.rel, depth + 1);
    }
  };
  await visit('', 0);
  return lines.join('\n');
}

module.exports = { IGNORE_DIRS, resolveInside, toRel, looksBinary, listDir, readText, writeText, remove, exists, walk, findFiles, searchText, overview };
