'use strict';
// Tool calling for models that have no native function-calling support -
// which is most small local models. The model writes plain-text blocks, we
// parse them. File writes use a tag form so the model never has to escape a
// whole file as a JSON string (small models get that wrong constantly).

const TOOL_TAG = /<(tool_call|write_file|edit_file|tool_response)\b/;
const TAG_NAMES = ['tool_call', 'write_file', 'edit_file', 'tool_response', 'think'];

function prompt(tools) {
  const simple = tools.filter((t) => !['write_file', 'edit_file'].includes(t.name)).map((t) => {
    const props = t.parameters.properties;
    const args = Object.keys(props).map((k) => (t.parameters.required.includes(k) ? k : `${k}?`)).join(', ');
    return `- ${t.name}(${args}): ${t.description}`;
  });
  return `
# Tools
You work on the project by calling tools. To call one, write a block exactly like this:

<tool_call>
{"name": "read_file", "arguments": {"path": "src/app.js"}}
</tool_call>

Tools you can call this way:
${simple.join('\n')}

To create a file or replace a whole file, write its content between tags (no JSON, no escaping):

<write_file path="src/new-file.js">
the complete file content
</write_file>

To change part of an existing file, give the exact lines to find and their replacement:

<edit_file path="src/app.js">
<<<<<<< SEARCH
the exact lines currently in the file
=======
the new lines
>>>>>>> REPLACE
</edit_file>

Rules:
- After your tool blocks, stop writing and wait. The results come back in <tool_response> tags. Never write a <tool_response> yourself.
- Read a file before you edit it. SEARCH text must match the file exactly.
- Write each file once. When files are long, send one file per reply.
- When the work is finished, answer normally with no tool block.`;
}

function stripFence(text) {
  const m = /^\s*```[\w+-]*\n([\s\S]*?)\n?```\s*$/.exec(text);
  return m ? m[1] : text;
}

function parseJsonCall(body) {
  let text = stripFence(body).trim();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return { error: true };
    try { json = JSON.parse(text.slice(start, end + 1)); } catch { return { error: true }; }
  }
  const call = normalizeCall(json);
  return call || { error: true };
}

function normalizeCall(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const name = json.name || json.tool || (json.function && json.function.name);
  let args = json.arguments ?? json.parameters ?? json.args ?? (json.function && json.function.arguments) ?? {};
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
  if (!name || typeof name !== 'string') return null;
  return { name, args: args && typeof args === 'object' ? args : {} };
}

/**
 * Tool calls written without the <tool_call> tags: the whole reply is the
 * JSON (one object, a list, or one object per line), or it sits in a fenced
 * block. Only accepted when every call names a tool that exists, so ordinary
 * JSON in an answer is never mistaken for a call.
 */
function bareCalls(text, names) {
  const tryJson = (source) => {
    let json;
    try { json = JSON.parse(source); } catch { return null; }
    const list = (Array.isArray(json) ? json : [json]).map(normalizeCall);
    return list.length && list.every((c) => c && names.includes(c.name)) ? list : null;
  };
  const found = [];
  const fenceRe = /```[\w+-]*[ \t]*\r?\n([\s\S]*?)```/g;
  let m;
  while ((m = fenceRe.exec(text))) {
    const calls = tryJson(m[1].trim());
    if (calls) calls.forEach((call, i) => found.push({ index: m.index + i / 1e6, call }));
  }
  if (found.length) return found;

  const body = text.trim();
  if (!/^[[{]/.test(body)) return found;
  let calls = tryJson(body);
  if (!calls) {
    const each = body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map(tryJson);
    if (each.length && each.every(Boolean)) calls = each.flat();
  }
  (calls || []).forEach((call, i) => found.push({ index: i / 1e6, call }));
  return found;
}

let counter = 0;
const newId = () => `call_${Date.now().toString(36)}_${(counter++).toString(36)}`;

/**
 * Pulls tool blocks out of model text. A block whose closing tag never
 * arrived is marked `incomplete`; the caller decides what that means (it only
 * matters when the reply was cut off by the output limit).
 * @param {string} text
 * @param {string[]} [names] known tool names; enables untagged JSON calls
 * @returns {{clean:string, calls:Array<{id,name,args,argsError?,incomplete?}>}}
 */
function parse(text, names) {
  // Anything from a <tool_response> on is the model inventing a result.
  text = String(text || '').replace(/<tool_response\b[\s\S]*$/, '');
  const found = [];
  const add = (index, call) => found.push({ index, call: { id: newId(), ...call } });
  let m;

  const callRe = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g;
  while ((m = callRe.exec(text))) {
    const parsed = parseJsonCall(m[1]);
    const closed = m[0].endsWith('</tool_call>');
    const named = /"name"\s*:\s*"([\w-]+)"/.exec(m[1]);
    if (parsed.error) add(m.index, { name: !closed && named ? named[1] : 'invalid_call', args: {}, argsError: 'That tool_call block was not valid JSON.', ...(closed ? {} : { incomplete: true }) });
    else add(m.index, parsed);
    if (!m[0]) break;
  }

  const writeRe = /<write_file\s+path\s*=\s*["']([^"']+)["']\s*>\r?\n?([\s\S]*?)(?:\r?\n?<\/write_file>|$)/g;
  while ((m = writeRe.exec(text))) {
    const closed = m[0].endsWith('</write_file>');
    add(m.index, { name: 'write_file', args: { path: m[1].trim(), content: stripFence(m[2]) }, ...(closed ? {} : { incomplete: true }) });
    if (!m[0]) break;
  }

  const editRe = /<edit_file\s+path\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)(?:<\/edit_file>|$)/g;
  while ((m = editRe.exec(text))) {
    const file = m[1].trim();
    const closed = m[0].endsWith('</edit_file>');
    const blockRe = /<{5,}\s*SEARCH\s*\r?\n([\s\S]*?)\r?\n?={5,}\s*\r?\n([\s\S]*?)\r?\n?>{5,}\s*REPLACE/g;
    let b;
    let any = false;
    let end = 0;
    while ((b = blockRe.exec(m[2]))) {
      any = true;
      end = b.index + b[0].length;
      add(m.index + b.index / 1e6, { name: 'edit_file', args: { path: file, old_text: b[1], new_text: b[2] } });
    }
    const needs = 'The edit_file block needs a <<<<<<< SEARCH / ======= / >>>>>>> REPLACE section.';
    if (!any) add(m.index, { name: 'edit_file', args: { path: file }, argsError: needs, ...(closed ? {} : { incomplete: true }) });
    // Whole sections before the end still count; a section left open does not.
    else if (!closed && /<{5,}\s*SEARCH/.test(m[2].slice(end))) add(m.index + 0.5, { name: 'edit_file', args: { path: file }, argsError: needs, incomplete: true });
    if (!m[0]) break;
  }

  if (!found.length && Array.isArray(names) && names.length) {
    for (const item of bareCalls(text, names)) add(item.index, item.call);
  }

  if (!found.length) return { clean: text.trim(), calls: [] };
  found.sort((a, b) => a.index - b.index);
  return { clean: text.slice(0, Math.floor(found[0].index)).trim(), calls: found.map((f) => f.call) };
}

/** Writes a tool call back as the text block the model would have produced. */
function render(call) {
  const a = call.args || {};
  if (call.name === 'write_file' && typeof a.content === 'string') return `<write_file path="${a.path}">\n${a.content}\n</write_file>`;
  if (call.name === 'edit_file' && typeof a.old_text === 'string') return `<edit_file path="${a.path}">\n<<<<<<< SEARCH\n${a.old_text}\n=======\n${a.new_text}\n>>>>>>> REPLACE\n</edit_file>`;
  return `<tool_call>\n${JSON.stringify({ name: call.name, arguments: a })}\n</tool_call>`;
}

/**
 * Splits raw streamed text into what the user should see while it streams:
 * "<think>" content becomes reasoning, tool blocks are hidden.
 */
function splitThink(raw) {
  const open = /^\s*<think>/.exec(raw);
  if (!open) return { reasoning: '', rest: raw, open: false };
  const end = raw.indexOf('</think>');
  if (end < 0) return { reasoning: raw.slice(open[0].length), rest: '', open: true };
  return { reasoning: raw.slice(open[0].length, end), rest: raw.slice(end + 8).replace(/^\s+/, ''), open: false };
}

function splitStream(raw) {
  const { reasoning, rest, open } = splitThink(raw);
  if (open) return { reasoning, visible: '' };
  const cut = rest.search(TOOL_TAG);
  let visible = cut >= 0 ? rest.slice(0, cut) : rest;
  if (cut < 0) {
    // Hold back a half-written tag ("<tool_ca") so it never flashes on screen.
    const lt = visible.lastIndexOf('<');
    if (lt >= 0 && visible.length - lt <= 11) {
      const fragment = visible.slice(lt + 1);
      if (/^[a-z_]*$/.test(fragment) && TAG_NAMES.some((t) => t.startsWith(fragment))) visible = visible.slice(0, lt);
    }
  }
  return { reasoning, visible };
}

module.exports = { prompt, parse, render, splitStream, splitThink };
