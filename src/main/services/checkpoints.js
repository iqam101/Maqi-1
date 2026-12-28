'use strict';
// Undo support. Before the agent touches a file its original bytes are saved.
// When the turn ends the set of touched files becomes a "checkpoint" on disk,
// which can be reviewed (diff), undone, kept or committed - even after the app
// was restarted.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const paths = require('../paths');
const ws = require('./workspace');
const { unified } = require('./diff');

const fileOf = (id) => path.join(paths.checkpointsDir, `${id}.json`);
const decode = (b64) => (b64 == null ? null : Buffer.from(b64, 'base64'));
const asText = (buf) => (buf == null ? '' : ws.looksBinary(buf) ? null : buf.toString('utf8'));

class Recorder {
  constructor(chatId, workspace) {
    this.id = `cp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    this.chatId = chatId;
    this.workspace = workspace;
    this.before = new Map(); // rel path -> Buffer | null (did not exist)
  }

  /** Call before modifying a file. Only the first call per file records anything. */
  async capture(rel) {
    const abs = ws.resolveInside(this.workspace, rel);
    const key = ws.toRel(this.workspace, abs);
    if (this.before.has(key)) return;
    let buf = null;
    try { buf = await fsp.readFile(abs); } catch { /* new file */ }
    this.before.set(key, buf);
  }

  /** Writes the checkpoint to disk. Returns its summary, or null if nothing really changed. */
  async finalize() {
    const files = [];
    for (const [rel, before] of this.before) {
      let after = null;
      try { after = await fsp.readFile(ws.resolveInside(this.workspace, rel)); } catch { /* deleted */ }
      if (before === null && after === null) continue;
      if (before && after && before.equals(after)) continue;
      files.push({
        path: rel,
        status: before === null ? 'added' : after === null ? 'deleted' : 'modified',
        before: before ? before.toString('base64') : null,
        after: after ? after.toString('base64') : null,
      });
    }
    if (!files.length) return null;
    const data = { id: this.id, chatId: this.chatId, workspace: this.workspace, createdAt: Date.now(), state: 'pending', files };
    await fsp.writeFile(fileOf(this.id), JSON.stringify(data));
    return summarize(data);
  }
}

function summarize(data) {
  return {
    id: data.id,
    chatId: data.chatId,
    workspace: data.workspace,
    createdAt: data.createdAt,
    state: data.state,
    files: data.files.map((f) => {
      const before = asText(decode(f.before));
      const after = asText(decode(f.after));
      const stats = before === null || after === null ? { added: 0, removed: 0 } : unified(before, after, 0);
      return { path: f.path, status: f.status, added: stats.added, removed: stats.removed };
    }),
  };
}

async function load(id) {
  if (!/^cp_[\w]+$/.test(String(id))) throw new Error('Unknown checkpoint.');
  return JSON.parse(await fsp.readFile(fileOf(id), 'utf8'));
}

async function get(id) { return summarize(await load(id)); }

async function fileDiff(id, rel) {
  const data = await load(id);
  const file = data.files.find((f) => f.path === rel);
  if (!file) throw new Error('That file is not part of this change.');
  const before = asText(decode(file.before));
  const after = asText(decode(file.after));
  if (before === null || after === null) return { path: rel, status: file.status, binary: true, hunks: [], added: 0, removed: 0 };
  return { path: rel, status: file.status, binary: false, ...unified(before, after, 3) };
}

/** Puts files back the way they were. `only` limits the undo to some paths. */
async function undo(id, only) {
  const data = await load(id);
  const restored = [];
  for (const file of data.files) {
    if (only && !only.includes(file.path)) continue;
    const abs = ws.resolveInside(data.workspace, file.path);
    if (file.before === null) await fsp.rm(abs, { force: true });
    else {
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, decode(file.before));
    }
    restored.push(file.path);
  }
  if (!only) await setState(id, 'undone');
  return restored;
}

async function setState(id, state) {
  const data = await load(id);
  data.state = state;
  await fsp.writeFile(fileOf(id), JSON.stringify(data));
  return summarize(data);
}

async function listForWorkspace(workspace) {
  const names = await fsp.readdir(paths.checkpointsDir).catch(() => []);
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const data = JSON.parse(await fsp.readFile(path.join(paths.checkpointsDir, name), 'utf8'));
      if (path.resolve(data.workspace) === path.resolve(workspace)) out.push(summarize(data));
    } catch { /* skip damaged file */ }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, 30);
}

module.exports = { Recorder, get, fileDiff, undo, setState, listForWorkspace };
