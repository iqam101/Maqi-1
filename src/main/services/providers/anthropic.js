'use strict';
// Claude through the official Anthropic SDK (Messages API, streaming).
//
// Request shape, richest first. A model that does not accept one of these
// features answers 400 before producing any output, and we step down:
//   1. beta endpoint: adaptive thinking (summarised so the user can see it),
//      plus server-side refusal fallbacks
//   2. adaptive thinking only
//   3. plain request (older models)
// The level that works is remembered per model.
const { ProviderError } = require('./openaiCompat');

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const DEFAULT_MAX_TOKENS = 64000;
const levelByModel = new Map();
let sdkClass = null;

function sdk() {
  if (!sdkClass) {
    const mod = require('@anthropic-ai/sdk');
    sdkClass = mod.Anthropic || mod.default || mod;
  }
  return sdkClass;
}

function makeClient({ apiKey, baseUrl }) {
  const Anthropic = sdk();
  const options = {};
  // With no key the SDK resolves ANTHROPIC_API_KEY or an "ant auth login" profile.
  if (apiKey) options.apiKey = apiKey;
  if (baseUrl) options.baseURL = baseUrl;
  try {
    return new Anthropic(options);
  } catch (err) {
    throw new ProviderError(`No Claude credentials found. Add an API key in Models > Online. (${err.message})`, 401);
  }
}

function toProviderError(err) {
  const Anthropic = sdk();
  if (err instanceof Anthropic.AuthenticationError) return new ProviderError('The Anthropic API key was rejected.', 401);
  if (err instanceof Anthropic.PermissionDeniedError) return new ProviderError(`Anthropic denied the request: ${err.message}`, 403);
  if (err instanceof Anthropic.NotFoundError) return new ProviderError(`Model not found: ${err.message}`, 404);
  if (err instanceof Anthropic.RateLimitError) return new ProviderError('Anthropic rate limit reached. Wait a moment and try again.', 429);
  if (err instanceof Anthropic.APIError) return new ProviderError(err.message, err.status || 500);
  return err;
}

function buildRequests({ model, system, messages, tools, params }) {
  const base = { model, max_tokens: params.maxTokens > 0 ? params.maxTokens : DEFAULT_MAX_TOKENS, messages };
  if (system) base.system = system;
  if (tools && tools.length) {
    // eager_input_streaming: large inputs (whole files) stream as they are
    // written instead of arriving in one burst. Inputs are validated by the
    // caller before any tool runs.
    base.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters, eager_input_streaming: true }));
  }
  const thinking = { ...base, thinking: { type: 'adaptive', display: 'summarized' } };
  if (params.effort && params.effort !== 'default') thinking.output_config = { effort: params.effort };
  return [
    { beta: true, body: { ...thinking, betas: [FALLBACK_BETA], fallbacks: 'default' } },
    { beta: false, body: thinking },
    { beta: false, body: base },
  ];
}

/**
 * @returns {Promise<{content:string, reasoning:string, toolCalls:Array, stopReason:string, raw:Array, usage:object, notice?:string}>}
 */
async function streamChat({ apiKey, baseUrl, model, system, messages, tools, params = {}, signal, onText, onReasoning, onToolStart, onReset }) {
  const Anthropic = sdk();
  const client = makeClient({ apiKey, baseUrl });
  const requests = buildRequests({ model, system, messages, tools, params });
  let level = levelByModel.get(model) || 0;
  let jsonRetries = 0;

  for (;;) {
    const request = requests[level];
    const api = request.beta ? client.beta.messages : client.messages;
    let streamed = false;
    let stream;
    const abort = () => { try { stream && stream.abort(); } catch { /* already finished */ } };
    try {
      stream = api.stream(request.body, { signal });
      if (signal) signal.addEventListener('abort', abort, { once: true });
      for await (const event of stream) {
        if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
          if (onToolStart) onToolStart(event.content_block.name);
        } else if (event.type === 'content_block_delta') {
          if (event.delta.type === 'text_delta') { streamed = true; if (onText) onText(event.delta.text); }
          else if (event.delta.type === 'thinking_delta') { streamed = true; if (onReasoning) onReasoning(event.delta.thinking); }
        }
      }
      const message = await stream.finalMessage();
      levelByModel.set(model, level);
      return summarize(message);
    } catch (err) {
      if (signal && signal.aborted) throw err;
      if (err instanceof Anthropic.BadRequestError && !streamed && level < requests.length - 1) {
        level++; // this model does not take that request shape; step down
        continue;
      }
      if (err instanceof Anthropic.APIError) throw toProviderError(err);
      // Not an API error: a tool input that could not be parsed, or a dropped
      // connection. Re-issue the turn a couple of times.
      if (jsonRetries++ < 2) { if (onReset) onReset(); continue; }
      throw err;
    } finally {
      if (signal) signal.removeEventListener('abort', abort);
    }
  }
}

function summarize(message) {
  let content = '';
  let reasoning = '';
  const toolCalls = [];
  let notice = '';
  for (const block of message.content) {
    if (block.type === 'text') content += block.text;
    else if (block.type === 'thinking') reasoning += block.thinking || '';
    else if (block.type === 'tool_use') toolCalls.push({ id: block.id, name: block.name, args: block.input && typeof block.input === 'object' ? block.input : {} });
    else if (block.type === 'fallback') notice = `Answered by ${block.to && block.to.model ? block.to.model : 'a fallback model'} after the selected model declined.`;
  }
  // Blocks arrive in order, so when the output limit ends the reply only a
  // tool call in last position can be half-written (and with eager input
  // streaming its input may have been parsed from a truncated string).
  const lastBlock = message.content[message.content.length - 1];
  if (message.stop_reason === 'max_tokens' && lastBlock && lastBlock.type === 'tool_use' && toolCalls.length) toolCalls[toolCalls.length - 1].incomplete = true;
  if (message.stop_reason === 'refusal') {
    const why = message.stop_details && message.stop_details.explanation ? ` ${message.stop_details.explanation}` : '';
    notice = `Claude declined this request.${why}`;
  }
  // message.content goes back to the API unchanged on the next turn: thinking
  // blocks are only valid when replayed exactly as they were received.
  return { content, reasoning, toolCalls, stopReason: message.stop_reason, raw: message.content, usage: message.usage, notice };
}

async function listModels({ apiKey, baseUrl }) {
  const client = makeClient({ apiKey, baseUrl });
  const ids = [];
  try {
    for await (const model of client.models.list()) ids.push(model.id);
  } catch (err) {
    throw toProviderError(err);
  }
  return ids;
}

module.exports = { streamChat, listModels };
