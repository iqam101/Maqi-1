'use strict';
// Chat history: one JSON file per conversation plus a small index for the
// sidebar, so listing chats never has to open every file.
const fs = require('fs');
const path = require('path');
const paths = require('../paths');

const cache = new Map();
let index = null;

const fileOf = (id) => path.join(paths.chatsDir, `${id}.json`);
const indexFile = () => path.join(paths.chatsDir, 'index.json');
const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

function writeAtomic(file, text) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function loadIndex() {
  if (index) return index;
  try {
    index = JSON.parse(fs.readFileSync(indexFile(), 'utf8'));
  } catch {
    // Rebuild from the chat files (first run, or the index was lost).
    index = [];
    for (const name of fs.readdirSync(paths.chatsDir)) {
      if (!/^chat_.*\.json$/.test(name)) continue;
      try { index.push(meta(JSON.parse(fs.readFileSync(path.join(paths.chatsDir, name), 'utf8')))); } catch { /* skip */ }
    }
  }
  return index;
}

function meta(chat) {
  return { id: chat.id, title: chat.title, updatedAt: chat.updatedAt, workspace: chat.workspace || '', mode: chat.mode };
}

function list() {
  return loadIndex().slice().sort((a, b) => b.updatedAt - a.updatedAt);
}

function create({ workspace = '', mode = 'chat', modelRef = null } = {}) {
  const now = Date.now();
  const chat = { id: newId('chat'), title: 'New chat', createdAt: now, updatedAt: now, workspace, mode, modelRef, messages: [] };
  cache.set(chat.id, chat);
  return chat;
}

function load(id) {
  if (cache.has(id)) return cache.get(id);
  if (!/^chat_\w+$/.test(String(id))) throw new Error('Unknown chat.');
  const chat = JSON.parse(fs.readFileSync(fileOf(id), 'utf8'));
  cache.set(id, chat);
  return chat;
}

function save(chat) {
  chat.updatedAt = Date.now();
  writeAtomic(fileOf(chat.id), JSON.stringify(chat));
  const list = loadIndex();
  const at = list.findIndex((c) => c.id === chat.id);
  if (at >= 0) list[at] = meta(chat); else list.push(meta(chat));
  writeAtomic(indexFile(), JSON.stringify(list));
  return meta(chat);
}

function remove(id) {
  cache.delete(id);
  fs.rmSync(fileOf(id), { force: true });
  index = loadIndex().filter((c) => c.id !== id);
  writeAtomic(indexFile(), JSON.stringify(index));
}

function rename(id, title) {
  const chat = load(id);
  chat.title = String(title).trim().slice(0, 80) || chat.title;
  return save(chat);
}

/** Marks the "files changed" card of a checkpoint as kept / undone / committed. */
function setChangeState(chatId, checkpointId, state) {
  let chat;
  try { chat = load(chatId); } catch { return null; }
  const msg = chat.messages.find((m) => m.role === 'changes' && m.checkpointId === checkpointId);
  if (!msg) return null;
  msg.state = state;
  save(chat);
  return msg;
}

module.exports = { list, create, load, save, remove, rename, setChangeState, newId };
