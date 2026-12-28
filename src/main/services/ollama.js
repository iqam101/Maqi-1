'use strict';
// Optional Ollama integration. If the user already runs Ollama, Maqi can use
// the models it has and pull new ones by name, with progress, through
// Ollama's own local API. Nothing here is required for the built-in engine.
const store = require('../store');

function apiBase() {
  const provider = store.provider('ollama');
  const base = provider && provider.baseUrl ? provider.baseUrl : 'http://localhost:11434/v1';
  return base.replace(/\/+$/, '').replace(/\/v1$/, '');
}

async function status() {
  try {
    const res = await fetch(`${apiBase()}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return { running: false, models: [] };
    const json = await res.json();
    const models = (json.models || []).map((m) => ({ name: m.name, sizeGB: Number(((m.size || 0) / 1024 ** 3).toFixed(2)) }));
    return { running: true, models };
  } catch {
    return { running: false, models: [] };
  }
}

const pulls = new Map();

/**
 * Pulls a model through Ollama. Progress is reported in the same shape as
 * file downloads so the UI can show one kind of progress bar.
 */
async function pull(name, onProgress) {
  const model = String(name || '').trim();
  if (!/^[\w./-]+(:[\w.-]+)?$/.test(model)) throw new Error('That does not look like an Ollama model name (example: qwen2.5-coder:3b).');
  const id = `ollama:${model}`;
  if (pulls.has(id)) return { id };
  const controller = new AbortController();
  pulls.set(id, controller);
  const report = (patch) => onProgress({ id, kind: 'ollama', name: model, received: 0, total: 0, speed: 0, eta: null, percent: null, state: 'downloading', error: null, ...patch });

  (async () => {
    try {
      const res = await fetch(`${apiBase()}/api/pull`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, stream: true }), signal: controller.signal });
      if (!res.ok) throw new Error(`Ollama answered HTTP ${res.status}.`);
      const decoder = new TextDecoder();
      let buffer = '';
      let lastEmit = 0;
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          let json;
          try { json = JSON.parse(line); } catch { continue; }
          if (json.error) throw new Error(json.error);
          if (Date.now() - lastEmit < 250) continue;
          lastEmit = Date.now();
          const total = json.total || 0;
          const received = json.completed || 0;
          report({ received, total, percent: total ? Math.min(100, (received / total) * 100) : null, status: json.status });
        }
      }
      report({ state: 'done', percent: 100 });
    } catch (err) {
      if (controller.signal.aborted) report({ state: 'canceled' });
      else report({ state: 'error', error: /fetch failed|ECONNREFUSED/i.test(err.message) ? 'Ollama is not running. Start Ollama and try again.' : err.message });
    } finally {
      pulls.delete(id);
    }
  })();
  return { id };
}

function cancel(id) {
  const controller = pulls.get(id);
  if (controller) controller.abort();
}

module.exports = { status, pull, cancel };
