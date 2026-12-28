'use strict';
// Tool calling for models that have no native function-calling support -
// which is most small local models. The model writes plain-text blocks, we
// parse them. File writes use a tag form so the model never has to escape a
// whole file as a JSON string (small models get that wrong constantly).

const TOOL_TAG = /<(tool_call|write_file|edit_file)\b/;
const TAG_NAMES = ['tool_call', 'write_file', 'edit_file', 'think'];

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
- After your tool blocks, stop writing and wait. The results come back in <tool_response> tags.
- Read a file before you edit it. SEARCH text must match the file exactly.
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
  if (!json || typeof json !== 'object') return { error: true };
  const name = json.name || json.tool || (json.function && json.function.name);
  let args = json.arguments ?? json.parameters ?? json.args ?? (json.function && json.function.arguments) ?? {};
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
  if (!name) return { error: true };
  return { name: String(name), args: args && typeof args === 'object' ? args : {} };
}

let counter = 0;
const newId = () => `call_${Date.now().toString(36)}_${(counter++).toString(36)}`;

/**
 * Pulls tool blocks out of model text.
 * @returns {{clean:string, calls:Array<{id,name,args,argsError?}>}}
 */
function parse(text) {
  const found = [];
  const add = (index, call) => found.push({ index, call: { id: newId(), ...call } });
  let m;

  const callRe = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g;
  while ((m = callRe.exec(text))) {
    const parsed = parseJsonCall(m[1]);
    if (parsed.error) add(m.index, { name: 'invalid_call', args: {}, argsError: 'That tool_call block was not valid JSON.' });
    else add(m.index, parsed);
    if (!m[0]) break;
  }

  const writeRe = /<write_file\s+path\s*=\s*["']([^"']+)["']\s*>\r?\n?([\s\S]*?)(?:\r?\n?<\/write_file>|$)/g;
  while ((m = writeRe.exec(text))) {
    add(m.index, { name: 'write_file', args: { path: m[1].trim(), content: stripFence(m[2]) } });
    if (!m[0]) break;
  }

  const editRe = /<edit_file\s+path\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)(?:<\/edit_file>|$)/g;
  while ((m = editRe.exec(text))) {
    const file = m[1].trim();
    const blockRe = /<{5,}\s*SEARCH\s*\r?\n([\s\S]*?)\r?\n?={5,}\s*\r?\n([\s\S]*?)\r?\n?>{5,}\s*REPLACE/g;
    let b;
    let any = false;
    while ((b = blockRe.exec(m[2]))) {
      any = true;
      add(m.index + b.index / 1e6, { name: 'edit_file', args: { path: file, old_text: b[1], new_text: b[2] } });
    }
    if (!any) add(m.index, { name: 'edit_file', args: { path: file }, argsError: 'The edit_file block needs a <<<<<<< SEARCH / ======= / >>>>>>> REPLACE section.' });
    if (!m[0]) break;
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
