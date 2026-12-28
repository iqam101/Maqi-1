'use strict';
// Runs one user turn: stream the model's answer and, in agent mode, keep
// executing the tools it asks for until it is done. This loop is hosted here
// (not by a cloud service) because the tools act on the user's own files and
// some steps need the user's approval.
const fs = require('fs');
const path = require('path');
const store = require('../../store');
const chats = require('../chats');
const ws = require('../workspace');
const localModels = require('../localModels');
const { Recorder } = require('../checkpoints');
const openai = require('../providers/openaiCompat');
const anthropic = require('../providers/anthropic');
const { TOOLS, execute } = require('./tools');
const textTools = require('./textTools');
const convert = require('./convert');
const prompts = require('./prompts');

const TOOL_LABELS = {
  list_dir: 'Looking at folders', read_file: 'Reading a file', search_text: 'Searching the project', find_files: 'Finding files',
  write_file: 'Writing a file', edit_file: 'Editing a file', delete_file: 'Deleting a file', run_command: 'Running a command',
};

const titleFrom = (text) => String(text).trim().split('\n')[0].replace(/\s+/g, ' ').slice(0, 60) || 'New chat';

function friendly(err, target) {
  const message = err && err.message ? err.message : String(err);
  if (/fetch failed|ECONNREFUSED|ENOTFOUND/i.test(message)) {
    if (target && target.type === 'local') return 'Lost contact with the local engine. Try sending again.';
    const name = target && target.provider ? target.provider.name : 'the provider';
    return `Could not connect to ${name}. Check your internet connection${target && target.provider && !target.provider.needsKey ? ' and that the app is running' : ''}.`;
  }
  return message;
}

class ChatRunner {
  /** @param {{runtime: object, emit: (chatId:string, type:string, data?:object)=>void}} deps */
  constructor({ runtime, emit }) {
    this.runtime = runtime;
    this.emit = emit;
    this.active = new Map();
    this.textOnly = new Set(); // provider|model pairs that rejected native tool calls
  }

  isRunning(chatId) { return this.active.has(chatId); }

  stop(chatId) {
    const run = this.active.get(chatId);
    if (!run) return;
    run.controller.abort();
    for (const resolve of run.approvals.values()) resolve('deny');
    run.approvals.clear();
  }

  stopAll() { for (const id of [...this.active.keys()]) this.stop(id); }

  answerApproval(chatId, requestId, decision) {
    const run = this.active.get(chatId);
    const resolve = run && run.approvals.get(requestId);
    if (!resolve) return;
    run.approvals.delete(requestId);
    resolve(decision);
  }

  /** Starts a turn and returns at once; progress arrives as events. */
  send({ chatId, text, mode, modelRef, workspace }) {
    if (this.active.has(chatId)) throw new Error('This chat is still working. Stop it first.');
    const content = String(text || '').trim();
    if (!content) throw new Error('Type a message first.');
    const chat = chats.load(chatId);
    chat.mode = mode === 'agent' ? 'agent' : 'chat';
    chat.modelRef = modelRef || chat.modelRef;
    chat.workspace = workspace || '';
    if (!chat.messages.some((m) => m.role === 'user')) chat.title = titleFrom(content);

    const user = { id: chats.newId('m'), role: 'user', content, ts: Date.now() };
    chat.messages.push(user);
    const meta = chats.save(chat);
    this.emit(chatId, 'message', { message: user });
    this.emit(chatId, 'meta', { meta });

    const run = { controller: new AbortController(), approvals: new Map(), always: {}, recorder: null, target: null, usedLocal: false };
    this.active.set(chatId, run);
    this.emit(chatId, 'running', { running: true });
    run.promise = this.execute(chat, run);
    return { ok: true };
  }

  async execute(chat, run) {
    const chatId = chat.id;
    try {
      await this.loop(chat, run);
    } catch (err) {
      if (!run.controller.signal.aborted) {
        const failed = { id: chats.newId('m'), role: 'assistant', content: '', error: friendly(err, run.target), ts: Date.now() };
        chat.messages.push(failed);
        this.emit(chatId, 'message', { message: failed });
      }
    } finally {
      if (run.usedLocal) this.runtime.end();
      if (run.recorder) {
        const summary = await run.recorder.finalize().catch(() => null);
        if (summary) {
          const changes = { id: chats.newId('m'), role: 'changes', checkpointId: summary.id, files: summary.files, state: 'pending', ts: Date.now() };
          chat.messages.push(changes);
          this.emit(chatId, 'message', { message: changes });
        }
      }
      const meta = chats.save(chat);
      this.active.delete(chatId);
      this.emit(chatId, 'status', { text: '' });
      this.emit(chatId, 'done', { meta });
    }
  }

  resolveTarget(chat) {
    const ref = chat.modelRef && chat.modelRef.model ? chat.modelRef : store.get().selected;
    if (!ref || !ref.model) throw new Error('Pick a model first, using the model menu at the top.');
    if (ref.providerId === 'local') {
      return { type: 'local', id: 'local', model: ref.model, file: path.join(localModels.modelsDir(), path.basename(ref.model)), name: ref.model };
    }
    const provider = store.provider(ref.providerId);
    if (!provider) throw new Error('That provider no longer exists. Pick another model.');
    const apiKey = store.getSecret(provider.id);
    if (provider.needsKey && !apiKey && provider.type !== 'anthropic') throw new Error(`Add your ${provider.name} API key in Models > Online first.`);
    return { type: provider.type, id: provider.id, provider, model: ref.model, apiKey, name: ref.model };
  }

  async approve(chatId, run, kind, payload) {
    if (kind === 'command' && store.get().agent.approveCommands === 'auto') return true;
    if (run.always[kind]) return true;
    if (run.controller.signal.aborted) return false;
    const requestId = chats.newId('ap');
    const decision = await new Promise((resolve) => {
      run.approvals.set(requestId, resolve);
      this.emit(chatId, 'approval', { requestId, kind, ...payload });
    });
    this.emit(chatId, 'approval:closed', { requestId });
    if (decision === 'always') run.always[kind] = true;
    return decision === 'allow' || decision === 'always';
  }

  async loop(chat, run) {
    const chatId = chat.id;
    const settings = store.get();
    const signal = run.controller.signal;
    const target = this.resolveTarget(chat);
    run.target = target;

    const agentMode = chat.mode === 'agent' && Boolean(chat.workspace) && fs.existsSync(chat.workspace);
    if (chat.mode === 'agent' && !agentMode) throw new Error('Agent mode needs a project folder. Connect one with the folder button, or switch to Chat.');

    let baseUrl = target.provider ? target.provider.baseUrl : '';
    let contextSize = 0;
    if (target.type === 'local') {
      this.emit(chatId, 'status', { text: `Loading ${target.name} into memory…` });
      baseUrl = await this.runtime.ensure(target.file);
      this.runtime.begin();
      run.usedLocal = true;
      contextSize = this.runtime.settings().ctx;
    }
    if (signal.aborted) return;

    const pairKey = `${target.id}|${target.model}`;
    let toolMode = 'none';
    if (agentMode) {
      if (target.type === 'anthropic') toolMode = 'native';
      else if (target.type === 'local') toolMode = settings.local.toolMode === 'native' ? 'native' : 'text';
      else toolMode = target.provider.toolMode === 'text' || this.textOnly.has(pairKey) ? 'text' : 'native';
      run.recorder = new Recorder(chatId, chat.workspace);
    }

    const layout = agentMode ? await ws.overview(chat.workspace).catch(() => '') : '';
    const system = prompts.build({ agentMode, workspace: chat.workspace, layout, custom: settings.chat.systemPrompt });
    const limits = target.type === 'local'
      ? { readChars: Math.max(2500, Math.floor(contextSize * 1.1)), resultChars: Math.max(3000, Math.floor(contextSize * 1.3)) }
      : target.type === 'anthropic' ? { readChars: 120000, resultChars: 150000 } : { readChars: 40000, resultChars: 50000 };

    const ctx = {
      root: chat.workspace,
      checkpoint: run.recorder,
      limits,
      signal,
      onFileChanged: (rel) => this.emit(chatId, 'file-changed', { path: rel }),
      approveCommand: (command) => this.approve(chatId, run, 'command', { command }),
      approveEdit: settings.agent.approveEdits === 'ask' ? (info) => this.approve(chatId, run, 'edit', info) : null,
    };

    const maxSteps = agentMode ? Math.max(1, Number(settings.agent.maxSteps) || 25) : 1;
    for (let step = 0; step < maxSteps; step++) {
      const assistant = { id: chats.newId('m'), role: 'assistant', content: '', reasoning: '', model: target.model, providerId: target.id, ts: Date.now(), streaming: true };
      chat.messages.push(assistant);
      this.emit(chatId, 'message', { message: assistant });
      this.emit(chatId, 'status', { text: step === 0 ? 'Thinking…' : 'Working…' });

      const live = this.liveStream(chatId, assistant.id);
      let result;
      try {
        for (;;) {
          try {
            // The message being filled in is not part of its own prompt.
            const history = chat.messages.slice(0, -1);
            result = await this.callModel({ target, baseUrl, contextSize, system, history, toolMode, live, signal });
            break;
          } catch (err) {
            const unsupported = err instanceof openai.ProviderError && [400, 404, 422, 501].includes(err.status);
            if (toolMode === 'native' && target.type !== 'anthropic' && unsupported && !live.started()) {
              // This model or server has no native tool calling: use the text protocol.
              this.textOnly.add(pairKey);
              toolMode = 'text';
              continue;
            }
            throw err;
          }
        }
      } catch (err) {
        live.flush();
        assistant.streaming = false;
        assistant.content = live.visible();
        assistant.reasoning = live.reasoning();
        if (signal.aborted) assistant.stopped = true; else assistant.error = friendly(err, target);
        this.emit(chatId, 'message:update', { message: assistant });
        return;
      }
      live.flush();

      const think = textTools.splitThink(result.content || '');
      let content = think.rest;
      let calls = result.toolCalls || [];
      if (toolMode === 'text') {
        const parsed = textTools.parse(content);
        content = parsed.clean;
        calls = parsed.calls;
      }
      assistant.content = content;
      assistant.reasoning = [result.reasoning, think.reasoning].filter(Boolean).join('\n').trim();
      assistant.streaming = false;
      if (calls.length) assistant.toolCalls = calls.map((c) => ({ id: c.id, name: c.name, args: c.args, ...(c.argsError ? { argsError: c.argsError } : {}) }));
      if (result.raw) assistant.raw = { anthropic: result.raw };
      if (result.notice) assistant.notice = result.notice;
      if (!content && !calls.length && !assistant.notice) assistant.notice = 'The model returned an empty answer. Try again, or pick a different model.';
      this.emit(chatId, 'message:update', { message: assistant });

      if (!calls.length) return;

      const pushResult = (call, outcome) => {
        const message = { id: chats.newId('m'), role: 'tool', toolCallId: call.id, name: call.name, content: outcome.text, summary: outcome.summary, ts: Date.now() };
        if (outcome.isError) message.isError = true;
        if (call.name === 'run_command' && call.args) message.command = call.args.command;
        chat.messages.push(message);
        this.emit(chatId, 'message', { message });
      };

      // Tools only run on a response that ended in order to call them. A reply
      // cut off by the output limit (or declined) can hold half-written input.
      const complete = target.type === 'anthropic' ? result.stopReason === 'tool_use' : result.stopReason !== 'length';
      if (!complete) {
        for (const call of calls) pushResult(call, { text: 'Not run: the response ended before this tool call was complete.', isError: true, summary: `Not run: ${call.name}` });
        assistant.notice = assistant.notice || 'The answer was cut off before the tool calls were complete, so nothing was run. Ask it to continue in smaller steps.';
        this.emit(chatId, 'message:update', { message: assistant });
        return;
      }

      for (const call of calls) {
        if (signal.aborted) { pushResult(call, { text: 'Stopped by the user before this ran.', isError: true, summary: `Stopped: ${call.name}` }); continue; }
        this.emit(chatId, 'status', { text: `${TOOL_LABELS[call.name] || 'Working'}…` });
        pushResult(call, await execute(call, ctx));
      }
      chats.save(chat);
      if (signal.aborted) return;
    }

    if (agentMode) {
      const note = { id: chats.newId('m'), role: 'assistant', content: '', notice: `Paused after ${maxSteps} steps so this cannot run forever. Send "continue" to keep going. (The limit is in Settings > Agent.)`, ts: Date.now() };
      chat.messages.push(note);
      this.emit(chatId, 'message', { message: note });
    }
  }

  /** Batches streamed text into ~25 UI updates per second. */
  liveStream(chatId, messageId) {
    let raw = '';
    let direct = '';
    let visible = '';
    let reasoning = '';
    let sentVisible = 0;
    let sentReasoning = 0;
    let timer = null;
    let started = false;

    const flush = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      const text = visible.slice(sentVisible);
      const thought = reasoning.slice(sentReasoning);
      if (!text && !thought) return;
      sentVisible = visible.length;
      sentReasoning = reasoning.length;
      this.emit(chatId, 'delta', { messageId, text, reasoning: thought });
    };
    const schedule = () => { started = true; if (!timer) timer = setTimeout(flush, 40); };
    const recompute = () => {
      const split = textTools.splitStream(raw);
      // Both strings only ever grow, so sending the new tail is enough.
      if (split.visible.length >= visible.length) visible = split.visible;
      const joined = direct + split.reasoning;
      if (joined.length >= reasoning.length) reasoning = joined;
      schedule();
    };

    return {
      text: (chunk) => { raw += chunk; recompute(); },
      thought: (chunk) => { direct += chunk; recompute(); },
      reset: () => {
        if (timer) { clearTimeout(timer); timer = null; }
        raw = ''; direct = ''; visible = ''; reasoning = ''; sentVisible = 0; sentReasoning = 0;
        this.emit(chatId, 'reset', { messageId });
      },
      tool: (name) => this.emit(chatId, 'status', { text: `${TOOL_LABELS[name] || 'Preparing a step'}…` }),
      flush,
      started: () => started,
      visible: () => visible,
      reasoning: () => reasoning,
    };
  }

  callModel({ target, baseUrl, contextSize, system, history, toolMode, live, signal }) {
    const settings = store.get();
    const params = { temperature: Number(settings.chat.temperature), maxTokens: Number(settings.chat.maxTokens) || 0, effort: target.provider ? target.provider.effort : 'default' };
    const tools = toolMode === 'native' ? TOOLS : null;

    if (target.type === 'anthropic') {
      // Without tools in the request, earlier tool calls are sent as plain text.
      const hasToolHistory = history.some((m) => m.role === 'tool');
      const messages = toolMode !== 'native' && hasToolHistory ? convert.toText(history) : convert.toAnthropic(history);
      return anthropic.streamChat({
        apiKey: target.apiKey, baseUrl: target.provider.baseUrl, model: target.model, system, messages, tools, params, signal,
        onText: live.text, onReasoning: live.thought, onToolStart: live.tool, onReset: live.reset,
      });
    }

    const fullSystem = toolMode === 'text' ? system + textTools.prompt(TOOLS) : system;
    // Part of a local model's context window is kept free for its answer.
    const reserve = contextSize ? Math.min(2048, Math.floor(contextSize / 3)) : 0;
    const budget = contextSize ? Math.max(600, contextSize - reserve - convert.estimateTokens(fullSystem)) : 90000;
    const fitted = convert.fitContext(history, budget);
    const messages = [{ role: 'system', content: fullSystem }, ...(toolMode === 'native' ? convert.toOpenAI(fitted) : convert.toText(fitted))];
    if (contextSize && !(params.maxTokens > 0)) params.maxTokens = reserve;
    return openai.streamChat({
      baseUrl,
      apiKey: target.apiKey,
      model: target.type === 'local' ? path.basename(target.file) : target.model,
      messages,
      tools,
      params,
      extraHeaders: target.id === 'openrouter' ? { 'X-Title': 'Maqi 1' } : undefined,
      signal,
      onText: live.text,
      onReasoning: live.thought,
      onToolStart: live.tool,
    });
  }
}

module.exports = { ChatRunner };
