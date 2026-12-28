'use strict';
// Local GGUF models: what is installed, the curated catalog, Hugging Face
// search, and starting downloads.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const paths = require('../paths');
const store = require('../store');
const hardware = require('./hardware');
const { CATALOG, USES } = require('./catalog');

const HF = 'https://huggingface.co';

function modelsDir() {
  const custom = store.get().local.modelsDir;
  const dir = custom && custom.trim() ? custom.trim() : paths.defaultModelsDir;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function hfHeaders() {
  const token = store.getSecret('huggingface');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function listInstalled() {
  const dir = modelsDir();
  const names = await fsp.readdir(dir).catch(() => []);
  const out = [];
  for (const name of names) {
    if (!/\.gguf$/i.test(name)) continue;
    const stat = await fsp.stat(path.join(dir, name)).catch(() => null);
    if (!stat || !stat.isFile()) continue;
    const entry = CATALOG.find((c) => c.file.toLowerCase() === name.toLowerCase());
    out.push({
      file: name,
      path: path.join(dir, name),
      sizeGB: Number((stat.size / 1024 ** 3).toFixed(2)),
      name: entry ? entry.name : name.replace(/\.gguf$/i, ''),
      catalogId: entry ? entry.id : null,
      purpose: entry ? entry.purpose : 'Model you added yourself.',
      use: entry ? entry.use : [],
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

async function catalog() {
  const hw = hardware.info();
  const installed = new Set((await listInstalled()).map((m) => m.file.toLowerCase()));
  return CATALOG.map((c) => ({
    ...c,
    installed: installed.has(c.file.toLowerCase()),
    fits: c.ramGB <= hw.ramClass ? 'yes' : c.ramGB <= hw.ramClass + 4 ? 'tight' : 'no',
  }));
}

/** Rejects files that are not real GGUF models (e.g. an HTML error page). */
async function validateGguf(file) {
  const handle = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(4);
    await handle.read(buf, 0, 4, 0);
    if (buf.toString('latin1') !== 'GGUF') throw new Error('The downloaded file is not a GGUF model. Check the link and try again.');
  } finally {
    await handle.close();
  }
}

/** Accepts catalog ids, direct .gguf links and Hugging Face "blob" page links. */
function resolveDownload(input) {
  const entry = CATALOG.find((c) => c.id === input);
  if (entry) return { id: `model:${entry.file}`, url: entry.url, file: entry.file, name: entry.name };
  let url;
  try { url = new URL(String(input).trim()); } catch { throw new Error('That is not a valid link.'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('Only http(s) links are supported.');
  if (url.hostname.endsWith('huggingface.co')) url.pathname = url.pathname.replace('/blob/', '/resolve/');
  const file = decodeURIComponent(path.posix.basename(url.pathname));
  if (!/\.gguf$/i.test(file)) throw new Error('The link must point to a .gguf file. For a Hugging Face model page, use "Search Hugging Face" to pick a file.');
  url.search = '';
  return { id: `model:${file}`, url: url.toString(), file, name: file.replace(/\.gguf$/i, '') };
}

function startDownload(downloads, input) {
  const spec = resolveDownload(input);
  const dest = path.join(modelsDir(), spec.file);
  const isHf = new URL(spec.url).hostname.endsWith('huggingface.co');
  downloads.start({
    id: spec.id,
    kind: 'model',
    name: spec.name,
    url: spec.url,
    dest,
    headers: isHf ? hfHeaders() : {},
    validate: validateGguf,
    meta: { file: spec.file },
  });
  return { id: spec.id, file: spec.file };
}

async function remove(file) {
  const target = path.join(modelsDir(), path.basename(file));
  await fsp.rm(target, { force: true });
  await fsp.rm(target + '.part', { force: true });
}

async function importFile(source) {
  if (!/\.gguf$/i.test(source)) throw new Error('Pick a .gguf model file.');
  await validateGguf(source);
  const dest = path.join(modelsDir(), path.basename(source));
  if (path.resolve(dest) !== path.resolve(source)) await fsp.copyFile(source, dest);
  return path.basename(dest);
}

// ---- Hugging Face -----------------------------------------------------------

async function hfJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'Maqi-1', ...hfHeaders() } });
  if (!res.ok) throw new Error(`Hugging Face answered HTTP ${res.status}.`);
  return res.json();
}

async function searchHub(query) {
  const q = encodeURIComponent(String(query || '').trim());
  const data = await hfJson(`${HF}/api/models?search=${q}&filter=gguf&sort=downloads&direction=-1&limit=24`);
  return data.map((m) => ({ repo: m.id, downloads: m.downloads || 0, likes: m.likes || 0, page: `${HF}/${m.id}` }));
}

async function repoFiles(repo) {
  const clean = String(repo).replace(/^https?:\/\/huggingface\.co\//, '').split('/').slice(0, 2).join('/');
  if (!/^[\w.-]+\/[\w.-]+$/.test(clean)) throw new Error('Expected a repository like "owner/name".');
  const data = await hfJson(`${HF}/api/models/${clean}/tree/main?recursive=true`);
  const hw = hardware.info();
  return data
    .filter((f) => f.type === 'file' && /\.gguf$/i.test(f.path) && !/-\d{5}-of-\d{5}\.gguf$/i.test(f.path))
    .map((f) => {
      const size = (f.lfs && f.lfs.size) || f.size || 0;
      const sizeGB = size / 1024 ** 3;
      // Rule of thumb: the file, plus context memory, plus room for Windows.
      const needs = sizeGB * 1.25 + 2.5;
      return {
        file: f.path,
        sizeGB: Number(sizeGB.toFixed(2)),
        url: `${HF}/${clean}/resolve/main/${f.path}`,
        fits: needs <= hw.ramClass ? 'yes' : needs <= hw.ramClass + 3 ? 'tight' : 'no',
      };
    })
    .sort((a, b) => a.sizeGB - b.sizeGB);
}

module.exports = { USES, modelsDir, listInstalled, catalog, startDownload, remove, importFile, searchHub, repoFiles, validateGguf, resolveDownload };
