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
  /**
   * @param {object} [meta] { source: 'agent' | 'direct' (change this part) | 'manual' (saved in the editor) | 'rollback',
   *                          label?: string, target?: number, covers?: Array<{id, state}> }
   */
  constructor(chatId, workspace, meta = {}) {
    this.id = `cp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    this.chatId = chatId;
    this.workspace = workspace;
    this.meta = meta;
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
  async finalize(state = 'pending') {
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
    const data = { id: this.id, chatId: this.chatId, workspace: this.workspace, createdAt: Date.now(), state, source: this.meta.source || 'agent', files };
    for (const key of ['label', 'target', 'covers']) if (this.meta[key] != null) data[key] = this.meta[key];
    await fsp.writeFile(fileOf(this.id), JSON.stringify(data));
    return summarize(data);
  }
}

// Checkpoints written before sources were recorded: "change this part" used the chat id 'direct'.
const sourceOf = (data) => data.source || (data.chatId === 'direct' ? 'direct' : 'agent');

function summarize(data) {
  return {
    id: data.id,
    chatId: data.chatId,
    workspace: data.workspace,
    createdAt: data.createdAt,
    state: data.state,
    source: sourceOf(data),
    label: data.label || '',
    target: data.target || 0,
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

/** Writes one file back as it was before a change (or removes it if the change created it). */
async function restoreFile(workspace, file) {
  const abs = ws.resolveInside(workspace, file.path);
  if (file.before === null) await fsp.rm(abs, { force: true });
  else {
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, decode(file.before));
  }
}

/**
 * Puts files back the way they were. `only` limits the undo to some paths.
 * Undoing a "went back" entry also marks the changes it had reversed as in
 * effect again; those are returned as `revived`.
 * @returns {Promise<{restored: string[], revived: Array<object>}>}
 */
async function undo(id, only) {
  const data = await load(id);
  const restored = [];
  for (const file of data.files) {
    if (only && !only.includes(file.path)) continue;
    await restoreFile(data.workspace, file);
    restored.push(file.path);
  }
  const revived = [];
  if (!only) {
    await setState(id, 'undone');
    for (const cover of data.covers || []) {
      try {
        const earlier = await load(cover.id);
        if (earlier.state === 'undone') revived.push(await setState(cover.id, cover.state));
      } catch { /* that checkpoint is gone */ }
    }
  }
  return { restored, revived };
}

async function setState(id, state) {
  const data = await load(id);
  data.state = state;
  await fsp.writeFile(fileOf(id), JSON.stringify(data));
  return summarize(data);
}

async function loadAll(workspace) {
  const names = await fsp.readdir(paths.checkpointsDir).catch(() => []);
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const data = JSON.parse(await fsp.readFile(path.join(paths.checkpointsDir, name), 'utf8'));
      if (path.resolve(data.workspace) === path.resolve(workspace)) out.push(data);
    } catch { /* skip damaged file */ }
  }
  return out;
}

/** Changes waiting for review (or, with `state: null`, every recorded change), newest first. */
async function listForWorkspace(workspace, { state = 'pending', limit = 30 } = {}) {
  const all = await loadAll(workspace);
  return all.filter((d) => !state || d.state === state).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map(summarize);
}

/** Every recorded change to this project, newest first: the restore points. */
const history = (workspace, limit = 150) => listForWorkspace(workspace, { state: null, limit });

/**
 * Goes back to a restore point: the project's files become what they were
 * just before change `id`. That change and every later one still in effect
 * are reversed, newest first. The going-back is recorded as an entry of its
 * own, so it can be undone like any other change.
 * @returns {Promise<{summary: object|null, undone: Array<object>}>}
 */
async function rollback(workspace, id) {
  const all = (await loadAll(workspace)).sort((a, b) => a.createdAt - b.createdAt);
  const at = all.findIndex((d) => d.id === id);
  if (at < 0) throw new Error('That restore point no longer exists.');
  // Entries already undone have no effect on the files any more. A "went back"
  // entry only reversed others, so the same holds for it.
  const covered = all.slice(at).filter((d) => d.state !== 'undone' && sourceOf(d) !== 'rollback').reverse();
  if (!covered.length) throw new Error('The project is already at that point: those changes were undone earlier.');
  const recorder = new Recorder('', workspace, { source: 'rollback', target: all[at].createdAt, covers: covered.map((d) => ({ id: d.id, state: d.state })) });
  const undone = [];
  for (const data of covered) {
    for (const file of data.files) {
      await recorder.capture(file.path);
      await restoreFile(workspace, file);
    }
    undone.push(await setState(data.id, 'undone'));
  }
  return { summary: await recorder.finalize('kept'), undone };
}

module.exports = { Recorder, get, fileDiff, undo, setState, listForWorkspace, history, rollback };
