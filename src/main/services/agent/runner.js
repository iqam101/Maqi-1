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

// What people call the thing they built. "the pos system", "my whole website", "this admin portal"...
const NOUN = 'app|apps|application|site|website|web site|web app|webapp|project|page|pages|server|servers|code|program|preview|system|software|pos|portal|dashboard|panel|frontend|front end|backend|back end|api|store|shop|platform|tool|game|bot|service|thing|#name#';
const NAMED = `(?:the |my |this |our |that )?(?:(?:whole|entire|full|complete|local|dev|web|new|updated|latest|current|pos|admin|owner|main|real|actual) ){0,3}(?:${NOUN})(?: (?:${NOUN}))?`;
// After "run": also "it", "this", "everything". After "open" or "test" only a named thing or "it",
// so that "test this" or "open that" still go to the model.
const THING = `(?:it|this|that|them|everything|all of it|both|${NAMED})`;
const THING_NAMED = `(?:it|${NAMED})`;
const LEAD = '(?:please |pls |now |ok |okay |k |yes |yeah |yep |sure |alright |so |and |then |just |go ahead and |can you |could you |will you |i want you to |i want to |i need you to |lets |let\'s |let us |time to )*';
const AFTER = '(?: locally| now| please| pls| again| up| for me| to test(?: it)?| and test(?: it)?| to check(?: it)?| to see(?: it)?| so i can (?:see|test|check|try)(?: it)?| and show me| in (?:the |my )?(?:browser|app|preview)| on (?:my |this )?(?:pc|computer|machine|laptop)| on localhost)*';
const built = new Map(); // project name -> its patterns, so they are compiled once
const patterns = (name) => {
  if (!built.has(name)) { if (built.size > 20) built.clear(); built.set(name, compile(name)); }
  return built.get(name);
};
const compile = (name) => {
  const fill = (s) => s.replace(/#name#/g, name || 'project');
  const thing = fill(THING);
  return {
    start: new RegExp(`^${LEAD}(?:(?:run|start|launch|preview|execute|boot|boot up|start up|fire up|spin up|bring up)(?: up)?(?: ${thing})?|(?:open|test|serve|try) ${fill(THING_NAMED)})${AFTER}$`),
    stop: new RegExp(`^${LEAD}(?:stop|close|kill|end|shut down|turn off)(?: running)? ${thing}(?: now| please)*$`),
  };
};
const plain = (text) => String(text || '').trim().toLowerCase().replace(/[.!?]+$/, '').replace(/[,;"'`]/g, ' ').replace(/\s+/g, ' ').trim();
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A short message that only asks to run (or stop) the project is done by the
 * app itself, with no model involved: "run", "ok run the system", "start my
 * website", "test it locally", "stop the server". `name` is the project
 * folder's name, so "run deen-leather-pos" works too. Anything else goes to
 * the model.
 * @returns {'start'|'stop'|''}
 */
function intent(text, name = '') {
  const t = plain(text);
  if (!t || t.length > 90) return '';
  // The folder name as typed, or with spaces where it has dashes.
  const folder = plain(name);
  const names = folder ? [...new Set([folder, folder.replace(/[-_.]+/g, ' ')])].map(escapeRe).join('|') : '';
  const p = patterns(names);
  if (p.start.test(t)) return 'start';
  if (p.stop.test(t)) return 'stop';
  return '';
}

/**
 * True when a longer request ends by asking to run the project: "fix the
 * header, then run the system". The agent is expected to do that itself; if
 * it does not, the app runs the project once the agent is done.
 */
function endsWithRun(text, name = '') {
  const parts = String(text || '').split(/[.;,!\n]|\band then\b|\bthen\b|\bafter that\b|\band\b/i).map((s) => s.trim()).filter(Boolean);
  return parts.length > 1 && intent(parts[parts.length - 1], name) === 'start';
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
    await this.startForUser(chat, run, root, text);
  }

  /** The user asked for the project to be run: start it, say how that went and show the card. */
  async startForUser(chat, run, root, text) {
    this.emit(chat.id, 'status', { text: 'Starting the project…' });
    const browser = /\bbrowser\b/i.test(text);
    const outcome = await this.runProject(root, run, { ask: false }, chat.id);
    const message = { id: chats.newId('m'), role: 'assistant', content: outcome.userText, ts: Date.now() };
    chat.messages.push(message);
    this.emit(chat.id, 'message', { message });
    if (outcome.card) this.pushCard(chat, { ...outcome.card, auto: true, browser });
    if (outcome.card && outcome.card.state === 'starting' && !outcome.card.url) this.tellWhenUp(chat.id, root, browser);
  }

  /**
   * A project that is slow to start (a first start on a busy PC can take
   * minutes): once its address appears, the chat says so. Gives up when the
   * project ends, another one is started, or after ten minutes.
   */
  tellWhenUp(chatId, root, browser) {
    const preview = this.preview;
    const started = preview.status().startedAt;
    const done = () => { clearTimeout(timer); preview.off('update', onUpdate); };
    const onUpdate = async (s) => {
      if (s.root !== root || s.startedAt !== started || ['failed', 'stopped', 'idle'].includes(s.state)) return done();
      if (!s.url) return;
      done();
      const page = await probe(s.url);
      // A turn in progress owns the chat; its own run of the project will report instead.
      if (this.active.has(chatId)) return;
      let chat;
      try { chat = chats.load(chatId); } catch { return; }
      const said = { id: chats.newId('m'), role: 'assistant', content: `The project is up now at ${s.url}.${page.status ? ` The page answered${page.ok ? '' : ' with an error'} (HTTP ${page.status})${page.title ? `, title "${page.title}"` : ''}.` : ''}`, ts: Date.now() };
      const card = { id: chats.newId('m'), role: 'preview', url: s.url, command: s.command, kind: s.kind, state: s.state, parts: (s.parts || []).map((p) => p.command), title: page.title, http: page.status, auto: browser, browser, ts: Date.now() };
      chat.messages.push(said, card);
      const meta = chats.save(chat);
      this.emit(chatId, 'message', { message: said });
      this.emit(chatId, 'message', { message: card });
      this.emit(chatId, 'meta', { meta });
    };
    const timer = setTimeout(done, 10 * 60 * 1000);
    if (timer.unref) timer.unref();
    preview.on('update', onUpdate);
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
      return {
        ...failed(`${plan.install.reason} Run "${plan.install.command}" with run_command first, then call run_project again.`,
          `${plan.install.reason} The Preview screen has a button that downloads them (it runs \`${plan.install.command}\` and needs the internet). Then say "run" again.`),
        card: { state: 'install', command: plan.install.command, kind: 'command', url: '' },
      };
    }
    if (ask && choice.kind === 'command' && !(await this.approve(chatId, run, 'command', { command: choice.command }))) {
      return { text: 'The user did not allow this command.', userText: 'Not started.', isError: true, summary: `Declined: ${choice.command.slice(0, 80)}` };
    }

    const signal = run.controller.signal;
    // While it starts, the chat shows the project's latest line, so a slow start does not look stuck.
    const progress = (s) => {
      const line = String(s.log || '').split('\n').map((l) => l.trim()).filter(Boolean).pop() || '';
      if (chatId && s.state === 'starting') this.emit(chatId, 'status', { text: `Starting the project… ${line.slice(0, 90)}` });
    };
    this.preview.on('update', progress);
    const status = await this.preview.startAndWait({ root, kind: choice.kind, command: choice.command, entry: choice.entry, companions: choice.companions, waitMs: choice.waitMs, signal })
      .finally(() => this.preview.off('update', progress));
    const output = tail(status.log);
    const printed = output && choice.kind === 'command' ? `\n\nOutput:\n${output}` : '';
    const shown = output && choice.kind === 'command' ? `\n\n\`\`\`\n${tail(status.log, 12, 1200)}\n\`\`\`` : '';
    const parts = status.parts || [];
    const card = { url: status.url, command: status.command, kind: status.kind, state: status.state, parts: parts.map((p) => p.command) };
    // The page's API (or other part) is started next to it; say so, and say if it has already died.
    const broken = parts.filter((p) => p.state === 'failed');
    const beside = !parts.length ? '' : broken.length
      ? ` "${broken.map((p) => p.command).join('", "')}" was started next to it but stopped with an error, so parts of the page may not work; see the output.`
      : ` "${parts.map((p) => p.command).join('", "')}" is running next to it.`;

    if (status.state === 'failed') {
      return failed(`The project stopped with an error (exit code ${status.exitCode}).${printed}`,
        `The project stopped with an error.${shown}\n\nIn Agent mode, ask me to fix it and I will read the error and try again.`);
    }
    if (status.state === 'stopped') {
      // A script or console program: it ran, printed what it prints, and ended. That is a result, not a failure.
      return {
        text: `"${status.command}" ran and finished (exit code ${status.exitCode}); nothing is left running.${printed || '\n\nIt printed nothing.'}`,
        userText: `\`${status.command}\` ran and finished.${shown || ' It printed nothing.'}`,
        summary: `Ran: ${status.command.slice(0, 80)}`,
      };
    }
    if (!status.url) {
      return {
        text: `Started "${status.command}". It is running but has not printed a web address, so it may still be starting, or it is a desktop or console program.${printed}`,
        userText: `Started \`${status.command}\`. It is running, but has not given a web address yet. If it is a website it may still be starting: the page opens on the Preview screen when it is ready, and I will say so here. If it is a desktop or console program, what it prints is on the Preview screen.${shown}`,
        summary: `Started: ${status.command.slice(0, 80)}`,
        card,
      };
    }
    const page = await probe(status.url, { signal });
    const answered = page.status
      ? `The page answered${page.ok ? '' : ' with an error'} (HTTP ${page.status})${page.title ? `, title "${page.title}"` : ''}.`
      : 'The address did not answer yet; it may still be starting.';
    return {
      text: `The project is running at ${status.url}. ${answered}${beside} The user can see it on the Preview screen.${printed}`,
      userText: `The project is running at ${status.url}. ${answered}${beside}`,
      isError: (Boolean(page.status) && !page.ok) || broken.length > 0,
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
      runProject: this.preview ? (args) => { run.ranProject = true; return this.runProject(chat.workspace, run, { command: args.command }, chatId); } : null,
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

      if (!calls.length) {
        // "…then run it": a model that finished without starting the project
        // (small ones often say they cannot) still leaves the user with it running.
        const asked = [...chat.messages].reverse().find((m) => m.role === 'user');
        if (agentMode && this.preview && !run.ranProject && !signal.aborted && asked && endsWithRun(asked.content, path.basename(chat.workspace))) {
          await this.startForUser(chat, run, chat.workspace, asked.content);
        }
        return;
      }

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

module.exports = { ChatRunner, friendly, intent, endsWithRun };
