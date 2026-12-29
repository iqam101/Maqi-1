'use strict';
// "Change this part" in the Files view. The model rewrites one part of a file
// to an instruction, and the app does the file work itself: it reads the
// lines, puts the new ones in their place and records the change for undo.
// No tool calling is involved, so this also works with small local models
// that cannot drive the agent reliably.
const path = require('path');
const store = require('../../store');
const ws = require('../workspace');
const project = require('../project');
const { Recorder } = require('../checkpoints');
const { unified } = require('../diff');
const openai = require('../providers/openaiCompat');
const anthropic = require('../providers/anthropic');
const textTools = require('./textTools');
const convert = require('./convert');
const prompts = require('./prompts');
const { placeholderLine } = require('./tools');
const { friendly } = require('./runner');

const CONTEXT_LINES = 12;
const MAX_PART_CHARS = 120_000; // online models; local ones are limited by their context size

/**
 * The code in a model reply: the first fenced block, or the whole reply when
 * the model used no fence. `closed` is false when the block never ended.
 */
function extractCode(reply, { markdown = false } = {}) {
  const rest = textTools.splitThink(String(reply || '')).rest;
  const open = /(^|\n)[ \t]*```[^\n`]*\n/.exec(rest);
  if (!open) return { code: rest.replace(/^\s*\n/, '').replace(/\s+$/, ''), fenced: false, closed: true };
  const tail = rest.slice(open.index + open[0].length);
  // A Markdown file can hold fences of its own, so there the last one closes the block.
  const closeRe = /(^|\n)[ \t]*```[ \t]*(?=\n|$)/g;
  let close = null;
  let m;
  while ((m = closeRe.exec(tail))) { close = m; if (!markdown) break; }
  if (!close) return { code: tail.replace(/\s+$/, ''), fenced: true, closed: false };
  return { code: tail.slice(0, close.index), fenced: true, closed: true };
}

/** A model often returns an indented part flush left; put the indentation back. */
function matchIndent(code, original) {
  const least = (text) => {
    const lines = text.split('\n').filter((l) => l.trim());
    if (!lines.length) return '';
    return lines.map((l) => /^[ \t]*/.exec(l)[0]).reduce((a, b) => (b.length < a.length ? b : a));
  };
  const had = least(original);
  if (!had || least(code)) return code;
  return code.split('\n').map((l) => (l.trim() ? had + l : l)).join('\n');
}

class QuickEdit {
  /** @param {{runtime: object, runner: object, emit: (id:string, type:string, data?:object)=>void}} deps */
  constructor({ runtime, runner, emit }) {
    this.runtime = runtime;
    this.runner = runner;
    this.emit = emit;
    this.active = new Map(); // request id -> AbortController
  }

  stop(id) {
    const controller = this.active.get(id);
    if (controller) controller.abort();
  }

  stopAll() { for (const controller of this.active.values()) controller.abort(); }

  /**
   * Asks the selected model for a new version of lines startLine..endLine
   * (the whole file when no lines are given). Nothing is written to disk.
   */
  async propose({ id, root, rel, startLine, endLine, instruction }) {
    const ask = String(instruction || '').trim();
    if (!ask) throw new Error('Say what to change first.');
    if (this.active.has(id)) throw new Error('This change is already being written.');

    const file = await ws.readText(root, rel);
    if (file.binary) throw new Error(`${rel} is not a text file.`);
    if (file.truncated) throw new Error(`${rel} is too large to change here.`);
    const lines = file.content.replace(/\r\n/g, '\n').split('\n');
    const whole = !(Number(startLine) > 0);
    // The empty line after a final line break is not part of anything to rewrite.
    const last = lines.length > 1 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
    const from = whole ? 1 : Math.min(Math.max(1, Math.trunc(startLine)), last);
    const to = whole ? last : Math.min(Math.max(from, Math.trunc(endLine) || from), last);
    const part = lines.slice(from - 1, to).join('\n');

    const target = this.runner.resolveTarget({});
    const settings = store.get();
    const controller = new AbortController();
    const signal = controller.signal;
    this.active.set(id, controller);
    let usedLocal = false;
    let timer = null;
    try {
      let baseUrl = target.provider ? target.provider.baseUrl : '';
      let contextSize = 0;
      if (target.type === 'local') {
        this.emit(id, 'status', { text: `Loading ${target.name} into memory…` });
        baseUrl = await this.runtime.ensure(target.file);
        this.runtime.begin();
        usedLocal = true;
        contextSize = this.runtime.settings().ctx;
      }
      if (signal.aborted) throw new Error('Stopped.');

      const describe = (withContext) => prompts.section({
        rel,
        language: project.languageOf(rel),
        before: withContext ? lines.slice(Math.max(0, from - 1 - CONTEXT_LINES), from - 1).join('\n') : '',
        part,
        after: withContext ? lines.slice(to, Math.min(last, to + CONTEXT_LINES)).join('\n') : '',
        from, to, whole, instruction: ask,
      });
      // The answer is about as long as the part itself, plus room for what is added.
      const answerRoom = Math.ceil(convert.estimateTokens(part) * 1.4) + 200;
      const size = (text) => convert.estimateTokens(prompts.SECTION + text) + 40;
      let user = describe(true);
      if (contextSize && size(user) + answerRoom > contextSize) user = describe(false);
      if (contextSize ? size(user) + answerRoom > contextSize : part.length > MAX_PART_CHARS) {
        throw new Error(whole
          ? `${rel} is too long for this model to rewrite in one go (${last} lines). Select the lines to change, then ask again.`
          : `Lines ${from}-${to} are too long for this model in one go. Select a smaller part${contextSize ? ', or raise the context size in Settings > Local models' : ''}.`);
      }

      const temperature = Number(settings.chat.temperature);
      const params = {
        temperature: Number.isFinite(temperature) ? Math.min(0.2, temperature) : 0.2,
        maxTokens: contextSize ? Math.max(256, contextSize - size(user) - 64) : 0,
        effort: target.provider ? target.provider.effort : 'default',
      };

      let raw = '';
      const onText = (chunk) => {
        raw += chunk;
        if (!timer) timer = setTimeout(() => { timer = null; this.emit(id, 'progress', { text: extractCode(raw).code }); }, 150);
      };
      this.emit(id, 'status', { text: 'Writing the change…' });
      const result = target.type === 'anthropic'
        ? await anthropic.streamChat({
          apiKey: target.apiKey, baseUrl: target.provider.baseUrl, model: target.model, system: prompts.SECTION,
          messages: [{ role: 'user', content: user }], tools: null, params, signal, onText, onReset: () => { raw = ''; },
        })
        : await openai.streamChat({
          baseUrl,
          apiKey: target.apiKey,
          model: target.type === 'local' ? path.basename(target.file) : target.model,
          messages: [{ role: 'system', content: prompts.SECTION }, { role: 'user', content: user }],
          tools: null,
          params,
          extraHeaders: target.id === 'openrouter' ? { 'X-Title': 'Maqi 1' } : undefined,
          signal,
          onText,
        });

      const cutOff = target.type === 'anthropic' ? result.stopReason === 'max_tokens' : result.stopReason === 'length';
      const got = extractCode(result.content, { markdown: /\.(md|markdown)$/i.test(rel) });
      if (cutOff && !(got.fenced && got.closed)) throw new Error('The model ran out of room before it finished this part, so nothing was changed. Select a smaller part and ask again.');
      if (!got.fenced && !got.code.trim()) throw new Error(result.notice || 'The model returned nothing. Try again, or pick a different model.');
      const stub = placeholderLine(got.code, part);
      if (stub) throw new Error(`The model wrote a placeholder ("${stub}") instead of the code itself, so nothing was changed. Select a smaller part and ask again.`);

      const fresh = matchIndent(got.code, part);
      const next = [...lines.slice(0, from - 1), ...(fresh === '' ? [] : fresh.split('\n')), ...lines.slice(to)];
      const beforeText = lines.join('\n');
      const afterText = next.join('\n');
      return {
        rel, from, to, whole,
        base: file.content,
        content: file.content.includes('\r\n') ? next.join('\r\n') : afterText,
        diff: unified(beforeText, afterText, 3),
        unchanged: beforeText === afterText,
        model: target.name,
      };
    } catch (err) {
      if (signal.aborted) throw new Error('Stopped.');
      throw new Error(friendly(err, target));
    } finally {
      if (timer) clearTimeout(timer);
      this.active.delete(id);
      if (usedLocal) this.runtime.end();
    }
  }

  /**
   * Saves a proposed change. It is recorded like an agent change, so it shows
   * under "Changes by Maqi" and can be reviewed, undone, kept or committed.
   */
  async apply({ root, rel, base, content, label }) {
    const file = await ws.readText(root, rel);
    if (file.content !== String(base)) throw new Error(`${rel} was changed after this suggestion was made. Ask again so the change fits the file as it is now.`);
    const recorder = new Recorder('direct', root, { source: 'direct', label: String(label || '').slice(0, 140) });
    await recorder.capture(rel);
    await ws.writeText(root, rel, String(content));
    return recorder.finalize();
  }
}

module.exports = { QuickEdit, extractCode, matchIndent };
