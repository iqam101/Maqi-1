'use strict';
// Maqi 1 - application entry point (Electron main process).
const path = require('path');
const { pathToFileURL } = require('url');
const { app, BrowserWindow, protocol, net, shell, safeStorage } = require('electron');
const paths = require('./paths');
const store = require('./store');
const { DownloadManager } = require('./services/downloader');
const { LlamaRuntime } = require('./services/llamaRuntime');
const { ChatRunner } = require('./services/agent/runner');
const { QuickEdit } = require('./services/agent/quickEdit');
const { ProjectRunner } = require('./services/preview');
const { Updater } = require('./services/updater');
const ipc = require('./ipc');

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
const APP_URL = 'maqi://app/index.html';
const selfTestArg = process.argv.find((a) => a.startsWith('--selftest='));

// A separate data folder can be forced for testing.
if (process.env.MAQI_DATA_DIR) app.setPath('userData', process.env.MAQI_DATA_DIR);

protocol.registerSchemesAsPrivileged([
  { scheme: 'maqi', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

paths.init(app.getPath('userData'));
store.init({
  encrypt: (text) => (safeStorage.isEncryptionAvailable() ? `dpapi:${safeStorage.encryptString(text).toString('base64')}` : `plain:${text}`),
  decrypt: (blob) => (blob.startsWith('dpapi:') ? safeStorage.decryptString(Buffer.from(blob.slice(6), 'base64')) : blob.replace(/^plain:/, '')),
});
if (store.get().general.hardwareAcceleration === false) app.disableHardwareAcceleration();

let mainWindow = null;
const send = (channel, payload) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
};

const downloads = new DownloadManager();
const runtime = new LlamaRuntime(downloads);
const preview = new ProjectRunner();
const runner = new ChatRunner({ runtime, preview, emit: (chatId, type, data) => send('chat:event', { chatId, type, ...(data || {}) }) });
const quick = new QuickEdit({ runtime, runner, emit: (id, type, data) => send('edit:event', { id, type, ...(data || {}) }) });
const updater = new Updater({
  downloads,
  currentVersion: app.getVersion(),
  portable: Boolean(process.env.PORTABLE_EXECUTABLE_FILE),
  quit: () => app.quit(),
});

downloads.on('progress', (job) => send('download:progress', job));
runtime.on('status', (status) => send('engine:status', status));
preview.on('update', (status) => send('run:event', status));
store.onChange(() => send('settings:changed', store.publicView()));

function serveApp() {
  protocol.handle('maqi', (request) => {
    const url = new URL(request.url);
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const file = path.normalize(path.join(RENDERER_DIR, rel));
    if (!file.startsWith(RENDERER_DIR + path.sep)) return new Response('Forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

function createWindow() {
  const saved = store.get().ui.bounds || {};
  mainWindow = new BrowserWindow({
    width: saved.width || 1280,
    height: saved.height || 820,
    x: saved.x,
    y: saved.y,
    minWidth: 880,
    minHeight: 560,
    show: false,
    backgroundColor: '#0b100d',
    title: 'Maqi 1',
    icon: path.join(RENDERER_DIR, 'assets', 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0b100d', symbolColor: '#9db5a6', height: 40 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  if (saved.maximized) mainWindow.maximize();
  mainWindow.removeMenu();
  mainWindow.once('ready-to-show', () => { if (!selfTestArg) mainWindow.show(); });

  // The window only ever shows the app itself; real links open in the browser.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('maqi://app/')) event.preventDefault();
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F12' && process.argv.includes('--dev')) mainWindow.webContents.toggleDevTools();
  });

  mainWindow.on('close', () => {
    if (mainWindow.isDestroyed()) return;
    const maximized = mainWindow.isMaximized();
    const bounds = maximized ? store.get().ui.bounds || {} : mainWindow.getBounds();
    store.set('ui.bounds', { ...bounds, maximized });
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadURL(APP_URL);
}

if (!app.requestSingleInstanceLock() && !selfTestArg) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    app.setAppUserModelId('com.iqam101.maqi1');
    serveApp();
    ipc.register({ getWindow: () => mainWindow, downloads, runtime, runner, quick, preview, updater, send });
    createWindow();
    if (selfTestArg) require('./selftest').run(mainWindow, selfTestArg.slice('--selftest='.length));
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    runner.stopAll();
    quick.stopAll();
    preview.killNow();
    runtime.killNow();
    store.flush();
  });
}
