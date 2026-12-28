// Actions shared by several views.
import { state, call, emit, setSetting } from './state.js';
import { toastError } from './ui.js';

export const goto = (view, detail) => emit('navigate', { view, detail });

export async function connectFolder() {
  try {
    const dir = await call('ws.pick');
    if (!dir) return null;
    state.workspace = dir;
    state.mode = 'agent';
    state.settings = await call('settings.get');
    emit('workspace', dir);
    return dir;
  } catch (err) {
    toastError(err);
    return null;
  }
}

export async function openFolder(dir) {
  try {
    state.workspace = await call('ws.open', dir);
    state.settings = await call('settings.get');
    emit('workspace', state.workspace);
    return state.workspace;
  } catch (err) {
    toastError(err);
    return null;
  }
}

export async function disconnectFolder() {
  await call('ws.close').catch(() => {});
  state.workspace = '';
  state.mode = 'chat';
  emit('workspace', '');
}

export async function selectModel(providerId, model) {
  await setSetting('selected', { providerId, model });
  emit('model', { providerId, model });
}

export async function refreshLocal() {
  try {
    state.local = await call('local.status');
    emit('local', state.local);
  } catch (err) {
    toastError(err);
  }
  return state.local;
}
