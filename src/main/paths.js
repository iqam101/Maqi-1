'use strict';
// Central place for every folder the app writes to. Nothing here imports
// Electron, so services can also run under plain Node in tests.
const fs = require('fs');
const path = require('path');

let root = null;

const SUBDIRS = ['chats', 'models', 'runtime', 'checkpoints', 'temp'];

function init(userDataDir) {
  root = userDataDir;
  fs.mkdirSync(root, { recursive: true });
  for (const d of SUBDIRS) fs.mkdirSync(path.join(root, d), { recursive: true });
}

function need() {
  if (!root) throw new Error('paths.init() was not called');
  return root;
}

module.exports = {
  init,
  get root() { return need(); },
  get settingsFile() { return path.join(need(), 'settings.json'); },
  get secretsFile() { return path.join(need(), 'secrets.json'); },
  get chatsDir() { return path.join(need(), 'chats'); },
  get defaultModelsDir() { return path.join(need(), 'models'); },
  get runtimeDir() { return path.join(need(), 'runtime'); },
  get checkpointsDir() { return path.join(need(), 'checkpoints'); },
  get tempDir() { return path.join(need(), 'temp'); },
};
