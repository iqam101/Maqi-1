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
const project = require('../project');
const localModels = require('../localModels');
const { Recorder } = require('../checkpoints');
const { probe } = require('../preview');
const openai = require('../providers/openaiCompat');
const anthropic = require('../providers/anthropic');
const { TOOLS, execute } = require('./tools');
const textTools = require('./textTools');
const convert = require('./convert');
const prompts = require('./prompts');

const TOOL_LABELS = {
  list_dir: 'Looking at folders', read_file: 'Reading a file', search_text: 'Searching the project', find_files: 'Finding files',
  write_file: 'Writing a file', edit_file: 'Editing a file', delete_file: 'Deleting a file', run_command: 'Running a command',
  run_project: 'Starting the project',
};

const titleFrom = (text) => String(text).trim().split('\n')[0].replace(/\s+/g, ' ').slice(0, 60) || 'New chat';

const THING = '(?:it|this|that|(?:the |my |this )?(?:app|application|site|website|web site|project|page|server|code|program|preview))';
const START = new RegExp(`^(?:please |pls |now |ok |okay |and |then |can you |could you )*(?:(?:run|start|launch|preview)(?: ${THING})?|(?:open|test|serve|show|try)(?: me)? ${THING})(?: locally| now| please| again| to test(?: it)?| and test(?: it)?| in (?:the |my )?(?:browser|app|preview)| on (?:my |this )?(?:pc|computer|machine))*$`);
const STOP = new RegExp(`^(?:please |pls |now |ok |okay )*(?:stop|close|kill|end|shut down)(?: running)? ${THING}(?: now| please)*$`);

/**
 * A short message that only asks to run (or stop) the project is done by the
 * app itself, with no model involved: "run", "run it", "start the app",
 * "test it locally", "stop the server". Anything longer goes to the model.
 * @returns {'start'|'stop'|''}
 */
function intent(text) {
  const t = String(text || '').trim().toLowerCase().replace(/[.!?]+$/, '').replace(/[,;]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 70) return '';
  if (START.test(t)) return 'start';
  if (STOP.test(t)) return 'stop';
  return '';
}

const tail = (log, lines = 25, chars = 2500) => String(log || '').split('\n').slice(-lines).join('\n').slice(-chars).trim();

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
  /** @param {{runtime: object, preview?: object, emit: (chatId:string, type:string, data?:object)=>void}} deps */
  constructor({ runtime, preview, emit }) {
    this.runtime = runtime;
    this.preview = preview || null; // runs the project (services/preview.js)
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

  /**
   * Ends the turn this chat is working on, because the user sent the next
   * message. What it had finished stays; its edits get their own "files
   * changed" card. Resolves once that turn has fully wound down.
   */
  async interrupt(chatId) {
    let run;
    while ((run = this.active.get(chatId))) {
      run.interrupted = true;
      this.stop(chatId);
      await Promise.resolve(run.promise).catch(() => {});
      if (this.active.get(chatId) === run) this.active.delete(chatId);
    }
  }

  /**
   * Starts a turn and returns once it is under way; progress arrives as
   * events. A message sent while the chat is still working interrupts that
   * work and is handled next.
   */
  async send({ chatId, text, mode, modelRef, workspace }) {
    const content = String(text || '').trim();
    if (!content) throw new Error('Type a message first.');
    await this.interrupt(chatId);
    const chat = chats.load(chatId);
    chat.mode = mode === 'agent' ? 'agent' : 'chat';
    chat.modelRef = modelRef || chat.modelRef;
    chat.workspace = workspace || '';
    return this.begin(chat, content, (c, run) => this.loop(c, run));
  }

  /**
   * "run" / "stop it" typed in the chat: the app starts (or stops) the
   * project itself. No model is needed, so this works in Chat mode and with
   * no model chosen.
   */
  async quick({ chatId, text, action, workspace }) {
    const content = String(text || '').trim();
    if (!content) throw new Error('Type a message first.');
    if (!workspace) throw new Error('Connect a project folder first.');
    await this.interrupt(chatId);
    const chat = chats.load(chatId);
    return this.begin(chat, content, (c, run) => this.quickTask(c, run, { action, root: workspace, text: content }));
  }

  begin(chat, content, task) {
    const chatId = chat.id;
    if (!chat.messages.some((m) => m.role === 'user')) chat.title = titleFrom(content);

    const user = { id: chats.newId('m'), role: 'user', content, ts: Date.now() };
    chat.messages.push(user);
    const meta = chats.save(chat);
    this.emit(chatId, 'message', { message: user });
    this.emit(chatId, 'meta', { meta });

    const run = { controller: new AbortController(), approvals: new Map(), always: {}, recorder: null, target: null, usedLocal: false, interrupted: false };
    this.active.set(chatId, run);
    this.emit(chatId, 'running', { running: true });
    run.promise = this.execute(chat, run, task);
    return { ok: true };
  }

  async quickTask(chat, run, { action, root, text }) {
    const chatId = chat.id;
    const say = (content) => {
      const message = { id: chats.newId('m'), role: 'assistant', content, ts: Date.now() };
      chat.messages.push(message);
      this.emit(chatId, 'message', { message });
    };
    if (!this.preview) { say('Running the project is not available.'); return; }
    if (action === 'stop') {
      const now = this.preview.status();
      if (now.state === 'running' || now.state === 'starting') { await this.preview.stop(); say('Stopped the project.'); }
      else say('Nothing is running right now.');
      return;
    }
    this.emit(chatId, 'status', { text: 'Starting the project…' });
    const outcome = await this.runProject(root, run, { ask: false });
    say(outcome.userText);
    if (outcome.card) this.pushCard(chat, { ...outcome.card, auto: true, browser: /\bbrowser\b/i.test(text) });
  }

  /** The card in the chat for a started project: where it runs, and buttons to look at it. */
  pushCard(chat, card) {
    const message = { id: chats.newId('m'), role: 'preview', ...card, ts: Date.now() };
    chat.messages.push(message);
    this.emit(chat.id, 'message', { message });
  }

  /**
   * Starts the project in `root` and reports how that went, worded once for
   * the model (`text`) and once for the user (`userText`).
   * @param {{command?: string, ask?: boolean}} options ask: a command needs the user's approval first
   */
  async runProject(root, run, { command = '', ask = true } = {}, chatId = '') {
    const failed = (text, userText = text) => ({ text, userText, isError: true, summary: 'Could not start the project' });
    if (!this.preview) return failed('Running the project is not available here.');
    const plan = await this.preview.suggest(root);
    const typed = String(command || '').trim();
    const choice = typed ? { kind: 'command', command: typed } : plan.options[0];
    if (!choice) {
      return failed('No HTML page and no start script were found, so the app does not know how to start this project. Call run_project again with "command" set to the command that starts it.',
        'I could not tell how this project starts: it has no HTML page and no start script. Open the Preview screen and type the command that starts it (for example `npm run dev` or `python app.py`).');
    }
    if (choice.missing) return failed(choice.missing);
    if (!typed && choice.kind === 'command' && plan.install) {
      return failed(`${plan.install.reason} Run "${plan.install.command}" with run_command first, then call run_project again.`,
        `${plan.install.reason} Open the Preview screen and press **Download them**, or switch to Agent and ask me to install them. Then say "run" again.`);
    }
    if (ask && choice.kind === 'command' && !(await this.approve(chatId, run, 'command', { command: choice.command }))) {
      return { text: 'The user did not allow this command.', userText: 'Not started.', isError: true, summary: `Declined: ${choice.command.slice(0, 80)}` };
    }

    const signal = run.controller.signal;
    const status = await this.preview.startAndWait({ root, kind: choice.kind, command: choice.command, entry: choice.entry, signal });
    const output = tail(status.log);
    const printed = output && choice.kind === 'command' ? `\n\nOutput:\n${output}` : '';
    const shown = output && choice.kind === 'command' ? `\n\n\`\`\`\n${tail(status.log, 12, 1200)}\n\`\`\`` : '';
    const card = { url: status.url, command: status.command, kind: status.kind, state: status.state };

    if (status.state === 'failed') {
      return failed(`The project stopped with an error (exit code ${status.exitCode}).${printed}`,
        `The project stopped with an error.${shown}\n\nIn Agent mode, ask me to fix it and I will read the error and try again.`);
    }
    if (status.state === 'stopped') {
      return failed(`The command finished (exit code ${status.exitCode}) without leaving anything running.${printed}`,
        `The command finished without leaving anything running.${shown}`);
    }
    if (!status.url) {
      return {
        text: `Started "${status.command}". It has not printed an address yet, so it may still be starting, or it is not a web app.${printed}`,
        userText: `Started \`${status.command}\`. It has not printed an address yet. Its output is on the Preview screen.${shown}`,
        summary: `Started: ${status.command.slice(0, 80)}`,
        card,
      };
    }
    const page = await probe(status.url, { signal });
    const answered = page.status
      ? `The page answered${page.ok ? '' : ' with an error'} (HTTP ${page.status})${page.title ? `, title "${page.title}"` : ''}.`
      : 'The address did not answer yet; it may still be starting.';
    return {
      text: `The project is running at ${status.url}. ${answered} The user can see it on the Preview screen.${printed}`,
      userText: `The project is running at ${status.url}. ${answered}`,
      isError: Boolean(page.status) && !page.ok,
      summary: `Running at ${status.url}`,
      card: { ...card, title: page.title, http: page.status },
    };
  }

  async execute(chat, run, task) {
    const chatId = chat.id;
    try {
      await task(chat, run);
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
    const about = agentMode ? await project.describe(chat.workspace).then((p) => p.text, () => '') : '';
    const system = prompts.build({ agentMode, workspace: chat.workspace, layout, about, custom: settings.chat.systemPrompt });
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
      runProject: this.preview ? (args) => this.runProject(chat.workspace, run, { command: args.command }, chatId) : null,
    };

    const maxSteps = agentMode ? Math.max(1, Number(settings.agent.maxSteps) || 25) : 1;
    let stalled = 0; // cut-off replies in a row that completed no step
    for (let step = 0; step < maxSteps; step++) {
      const assistant = { id: chats.newId('m'), role: 'assistant', content: '', reasoning: '', model: target.model, providerId: target.id, ts: Date.now(), streaming: true };
      chat.messages.push(assistant);
      this.emit(chatId, 'message', { message: assistant });
      this.emit(chatId, 'status', { text: step === 0 ? 'Thinking…' : 'Working…' });

      const live = this.liveStream(chatId, assistant.id);
      let result;
      let blanks = 0;
      try {
        for (;;) {
          try {
            // The message being filled in is not part of its own prompt.
            const history = chat.messages.slice(0, -1);
            result = await this.callModel({ target, baseUrl, contextSize, system, history, toolMode, live, signal });
            // A blank reply gets one more try. Small models sometimes open by
            // inventing a tool result, which is cut before anything is written.
            const blank = target.type !== 'anthropic' && !(result.toolCalls || []).length && !textTools.splitThink(result.content || '').rest.trim();
            if (blank && !signal.aborted && blanks++ < 1) { live.reset(); continue; }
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
        if (signal.aborted) { assistant.stopped = true; if (run.interrupted) assistant.interrupted = true; } else assistant.error = friendly(err, target);
        this.emit(chatId, 'message:update', { message: assistant });
        return;
      }
      live.flush();

      const think = textTools.splitThink(result.content || '');
      let content = think.rest;
      let calls = result.toolCalls || [];
      if (toolMode === 'text') {
        const parsed = textTools.parse(content, TOOLS.map((t) => t.name));
        content = parsed.clean;
        // Small models sometimes repeat a block word for word; once is enough.
        const seen = new Set();
        calls = parsed.calls.filter((c) => {
          const key = c.name + JSON.stringify(c.args);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }

      // A reply that ran into the output limit can end in a half-written tool
      // call. Everything before that last call arrived whole and is safe to run.
      const cutOff = target.type === 'anthropic' ? result.stopReason === 'max_tokens' : result.stopReason === 'length';
      for (const call of calls) {
        if (!call.incomplete) continue;
        if (!cutOff) { delete call.incomplete; continue; }
        // Keep only what identifies the step; the partial input is of no use.
        call.args = call.args && typeof call.args.path === 'string' ? { path: call.args.path } : {};
        delete call.argsError;
      }

      assistant.content = content;
      assistant.reasoning = [result.reasoning, think.reasoning].filter(Boolean).join('\n').trim();
      assistant.streaming = false;
      if (calls.length) assistant.toolCalls = calls.map((c) => ({ id: c.id, name: c.name, args: c.args, ...(c.argsError ? { argsError: c.argsError } : {}), ...(c.incomplete ? { incomplete: true } : {}) }));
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

      // Claude only: a reply that was declined or ended for any reason other
      // than calling tools (or the output limit) runs nothing.
      if (target.type === 'anthropic' && result.stopReason !== 'tool_use' && !cutOff) {
        for (const call of calls) pushResult(call, { text: 'Not run: the response ended before this tool call was complete.', isError: true, summary: `Not run: ${call.name}` });
        assistant.notice = assistant.notice || 'The answer ended before its steps were complete, so nothing was run.';
        this.emit(chatId, 'message:update', { message: assistant });
        return;
      }

      let ran = 0;
      let lost = 0;
      for (const call of calls) {
        if (signal.aborted) {
          pushResult(call, { text: run.interrupted ? 'Not run: the user sent a new message first.' : 'Stopped by the user before this ran.', isError: true, summary: `${run.interrupted ? 'Skipped' : 'Stopped'}: ${call.name}` });
          continue;
        }
        if (call.incomplete) {
          lost++;
          const what = call.args && call.args.path ? ` ${call.args.path}` : '';
          pushResult(call, {
            text: `Not run: your reply reached its length limit in the middle of this step, so it arrived incomplete. Send this one step again by itself.${/^(write|edit)_file$/.test(call.name) ?' If the file is too long for one reply, create it with the first part and add the rest with edit_file in later replies.' : ''}`,
            isError: true,
            summary: `Cut off: ${call.name}${what}`,
          });
          continue;
        }
        this.emit(chatId, 'status', { text: `${TOOL_LABELS[call.name] || 'Working'}…` });
        const outcome = await execute(call, ctx);
        pushResult(call, outcome);
        if (outcome.card) this.pushCard(chat, outcome.card);
        ran++;
      }
      chats.save(chat);
      if (signal.aborted) return;

      if (lost) {
        // The model is told which step was lost and tries it again on the next
        // pass. Two cut-offs in a row with nothing completed means one step is
        // simply too big for the limit, and repeating it would loop.
        stalled = ran ? 0 : stalled + 1;
        if (stalled >= 2) {
          assistant.notice = target.type === 'local'
            ? 'One step is too long for this model\'s answer limit, so I stopped. Raise the context size in Settings > Local models, pick a model with more room, or ask for the change in smaller pieces.'
            : 'One step is too long for the answer limit, so I stopped. Raise "Longest answer" in Settings > Chat, or ask for the change in smaller pieces.';
          this.emit(chatId, 'message:update', { message: assistant });
          return;
        }
        assistant.notice = ran
          ? `The answer reached its length limit. ${ran} ${ran === 1 ? 'step' : 'steps'} ran; the one that was cut off is being sent again.`
          : 'The answer reached its length limit before its first step was complete. Trying again in smaller pieces.';
        this.emit(chatId, 'message:update', { message: assistant });
      } else {
        stalled = 0;
      }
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
    if (contextSize && !(params.maxTokens > 0)) {
      // A local answer may use all the room the conversation leaves free, not
      // just the reserve: early in a chat that is most of the context window.
      // (The engine stops by itself if the estimate is too generous.)
      const used = convert.estimateTokens(JSON.stringify(messages));
      params.maxTokens = Math.max(reserve, contextSize - used - 64);
    }
    // The app sends tool results; a model that starts writing one is inventing it.
    if (toolMode === 'text') params.stop = ['<tool_response'];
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

module.exports = { ChatRunner, friendly, intent };
