'use strict';
// The only bridge between the page and the main process.
const { contextBridge, ipcRenderer } = require('electron');

const EVENTS = new Set(['chat:event', 'download:progress', 'engine:status', 'settings:changed', 'git:progress', 'edit:event', 'run:event']);

contextBridge.exposeInMainWorld('maqi', {
  async call(name, ...args) {
    const reply = await ipcRenderer.invoke('rpc', name, args);
    if (reply && reply.ok) return reply.value;
    const error = new Error(reply ? reply.error : 'No reply from the app.');
    if (reply && reply.state) error.state = reply.state;
    throw error;
  },
  on(channel, handler) {
    if (!EVENTS.has(channel)) throw new Error(`Unknown event: ${channel}`);
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
