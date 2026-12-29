'use strict';
// Streaming client for any OpenAI-compatible chat completions API. This one
// adapter serves OpenAI, Gemini, OpenRouter, Groq, Ollama, LM Studio and the
// built-in local engine (llama-server).

class ProviderError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
  }
}

function headers(apiKey, extra) {
  const h = { 'Content-Type': 'application/json', ...(extra || {}) };
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  return h;
}

const trimUrl = (u) => String(u || '').replace(/\/+$/, '');

async function explain(res) {
  let detail = '';
  try {
    const text = await res.text();
    try {
      const json = JSON.parse(text);
      detail = (json.error && (json.error.message || json.error)) || json.message || text;
      if (typeof detail !== 'string') detail = JSON.stringify(detail);
    } catch { detail = text; }
  } catch { /* no body */ }
  detail = String(detail).trim().slice(0, 600);
  const hint = res.status === 401 ? 'The API key was rejected. ' : res.status === 429 ? 'Rate limit or quota reached. ' : res.status === 404 ? 'Model or endpoint not found. ' : '';
  return new ProviderError(`${hint}${detail || `HTTP ${res.status}`}`, res.status);
}

/** Yields the payload of each "data:" line of a server-sent event stream. */
async function* sseData(res) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  if (buffer.startsWith('data:')) yield buffer.slice(5).trim();
}

/**
 * @returns {Promise<{content:string, reasoning:string, toolCalls:Array, stopReason:string, usage:object|null}>}
 */
async function streamChat({ baseUrl, apiKey, model, messages, tools, params = {}, extraHeaders, signal, onText, onReasoning, onToolStart }) {
  const body = { model, messages, stream: true };
  if (typeof params.temperature === 'number') body.temperature = params.temperature;
  if (params.maxTokens > 0) body.max_tokens = params.maxTokens;
  if (Array.isArray(params.stop) && params.stop.length) body.stop = params.stop;
  if (tools && tools.length) {
    body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  }

  const url = `${trimUrl(baseUrl)}/chat/completions`;
  const send = (payload) => fetch(url, { method: 'POST', headers: headers(apiKey, extraHeaders), body: JSON.stringify(payload), signal });

  let res = await send(body);
  if (res.status === 400 && ('temperature' in body || 'max_tokens' in body || 'stop' in body)) {
    // Some models (reasoning models in particular) reject sampling settings.
    const { temperature, max_tokens, stop, ...plain } = body; // eslint-disable-line no-unused-vars
    const retry = await send(plain);
    if (retry.ok) res = retry; else throw await explain(retry);
  }
  if (!res.ok) throw await explain(res);

  let content = '';
  let reasoning = '';
  let stopReason = '';
  let usage = null;
  const calls = new Map();

  for await (const data of sseData(res)) {
    if (!data || data === '[DONE]') continue;
    let json;
    try { json = JSON.parse(data); } catch { continue; }
    if (json.error) throw new ProviderError(json.error.message || JSON.stringify(json.error), 500);
    if (json.usage) usage = json.usage;
    const choice = json.choices && json.choices[0];
    if (!choice) continue;
    const delta = choice.delta || {};
    const thought = delta.reasoning_content || delta.reasoning;
    if (typeof thought === 'string' && thought) { reasoning += thought; if (onReasoning) onReasoning(thought); }
    if (typeof delta.content === 'string' && delta.content) { content += delta.content; if (onText) onText(delta.content); }
    for (const tc of delta.tool_calls || []) {
      const index = tc.index == null ? calls.size : tc.index;
      let call = calls.get(index);
      if (!call) { call = { id: '', name: '', argsText: '' }; calls.set(index, call); }
      if (tc.id) call.id = tc.id;
      if (tc.function && tc.function.name) {
        const first = !call.name;
        call.name += tc.function.name;
        if (first && onToolStart) onToolStart(call.name);
      }
      if (tc.function && typeof tc.function.arguments === 'string') call.argsText += tc.function.arguments;
    }
    if (choice.finish_reason) stopReason = choice.finish_reason;
  }

  const named = [...calls.values()].filter((c) => c.name);
  const toolCalls = named.map((c, i) => {
    const call = { id: c.id || `call_${Date.now().toString(36)}_${i}`, name: c.name, args: {} };
    try { call.args = c.argsText.trim() ? JSON.parse(c.argsText) : {}; } catch { call.argsError = 'The tool arguments were not valid JSON.'; }
    // Calls arrive one after another, so when the output limit ends the reply
    // only the last one can be half-written. Arguments that parse are whole.
    if (stopReason === 'length' && i === named.length - 1 && (call.argsError || !c.argsText.trim())) call.incomplete = true;
    return call;
  });

  return { content, reasoning, toolCalls, stopReason, usage };
}

async function listModels({ baseUrl, apiKey, extraHeaders }) {
  const res = await fetch(`${trimUrl(baseUrl)}/models`, { headers: headers(apiKey, extraHeaders), signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw await explain(res);
  const json = await res.json();
  const list = Array.isArray(json) ? json : json.data || json.models || [];
  return list.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean).map((id) => String(id).replace(/^models\//, '')).sort();
}

module.exports = { streamChat, listModels, ProviderError };
