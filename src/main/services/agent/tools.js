'use strict';
// The tools the agent can use inside the connected project folder.
// Each executor returns { text, isError?, summary } - `text` goes back to the
// model, `summary` is the one-line label shown in the chat.
const { spawn } = require('child_process');
const ws = require('../workspace');

const str = (description) => ({ type: 'string', description });
const int = (description) => ({ type: 'integer', description });
const bool = (description) => ({ type: 'boolean', description });
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const TOOLS = [
  {
    name: 'list_dir',
    description: 'List the files and folders inside a project folder.',
    parameters: schema({ path: str('Folder path relative to the project root. Use "." for the root.') }),
  },
  {
    name: 'read_file',
    description: 'Read a text file from the project. For long files, read a range of lines.',
    parameters: schema({ path: str('File path relative to the project root.'), start_line: int('First line to read (1-based). Optional.'), end_line: int('Last line to read. Optional.') }, ['path']),
  },
  {
    name: 'search_text',
    description: 'Search file contents across the project. Returns matching lines with file names and line numbers.',
    parameters: schema({ query: str('Text to look for.'), path: str('Folder to search in. Optional, defaults to the whole project.'), is_regex: bool('Treat the query as a regular expression. Optional.') }, ['query']),
  },
  {
    name: 'find_files',
    description: 'Find files by name. The pattern can be part of a name or a glob such as "*.css" or "src/**/*.js".',
    parameters: schema({ pattern: str('File name fragment or glob.') }, ['pattern']),
  },
  {
    name: 'write_file',
    description: 'Create a new file, or replace the whole content of an existing file.',
    parameters: schema({ path: str('File path relative to the project root.'), content: str('The complete new content of the file.') }, ['path', 'content']),
    mutates: true,
  },
  {
    name: 'edit_file',
    description: 'Change one part of an existing file: give the lines to find and the lines to put in their place. Every other line of the file stays as it is. Read the file first so old_text is copied from it.',
    parameters: schema({ path: str('File path relative to the project root.'), old_text: str('The lines currently in the file that should change, with enough surrounding lines to be unique.'), new_text: str('The lines to put in their place, written out in full.'), replace_all: bool('Replace every occurrence instead of exactly one. Optional.') }, ['path', 'old_text', 'new_text']),
    mutates: true,
  },
  {
    name: 'delete_file',
    description: 'Delete a file from the project.',
    parameters: schema({ path: str('File path relative to the project root.') }, ['path']),
    mutates: true,
  },
  {
    name: 'run_command',
    description: 'Run a PowerShell command in the project folder (for example to install packages, run tests or build). The user may be asked to approve it.',
    parameters: schema({ command: str('The command line to run.') }, ['command']),
    command: true,
  },
  {
    name: 'run_project',
    description: 'Start this project on the user\'s PC so it can be seen and tested (a website opens on the app\'s Preview screen). Use it when the user says run, start, preview or test it. Returns the address, whether the page answered, and what the project printed. The project keeps running afterwards; calling this again restarts it.',
    parameters: schema({ command: str('The command that starts the project, for example "npm run dev". Optional: leave it out and the app starts the project the usual way.') }),
    project: true,
  },
];

const byName = new Map(TOOLS.map((t) => [t.name, t]));

/** Checks model-supplied arguments against the tool schema. Returns an error string or null. */
function validate(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'Arguments must be a JSON object.';
  const props = tool.parameters.properties;
  for (const key of tool.parameters.required) {
    if (args[key] === undefined || args[key] === null) return `Missing required argument "${key}".`;
  }
  for (const [key, value] of Object.entries(args)) {
    const spec = props[key];
    if (!spec || value === undefined || value === null) continue;
    if (spec.type === 'string' && typeof value !== 'string') return `Argument "${key}" must be a string.`;
    if (spec.type === 'integer') {
      const n = Number(value);
      if (!Number.isFinite(n)) return `Argument "${key}" must be a number.`;
      args[key] = Math.trunc(n);
    }
    if (spec.type === 'boolean' && typeof value !== 'boolean') args[key] = value === 'true' || value === 1;
  }
  return null;
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}\n... [cut: ${text.length - max} more characters]` : text);
const countLines = (text) => (text ? text.split('\n').length : 0);

// ---- executors ----------------------------------------------------------------

async function listDir(args, ctx) {
  const rel = args.path || '.';
  const entries = await ws.listDir(ctx.root, rel === '.' ? '' : rel);
  if (!entries.length) return { text: '(empty folder)', summary: `Listed ${rel}` };
  const shown = entries.slice(0, 200).map((e) => (e.type === 'dir' ? `${e.name}/` : `${e.name}  (${e.size} bytes)`));
  if (entries.length > 200) shown.push(`... and ${entries.length - 200} more`);
  return { text: shown.join('\n'), summary: `Listed ${rel} (${entries.length} items)` };
}

async function readFile(args, ctx) {
  const file = await ws.readText(ctx.root, args.path);
  if (file.binary) return { text: `${args.path} is a binary file and cannot be shown as text.`, isError: true, summary: `Could not read ${args.path}` };
  const lines = file.content.replace(/\r\n/g, '\n').split('\n');
  const total = lines.length;
  const from = Math.max(1, args.start_line || 1);
  const to = Math.min(total, args.end_line || total);
  if (from > total) return { text: `${args.path} has only ${total} lines.`, isError: true, summary: `Could not read ${args.path}` };
  let body = lines.slice(from - 1, to).join('\n');
  let note = '';
  if (body.length > ctx.limits.readChars) {
    body = body.slice(0, ctx.limits.readChars);
    const lastBreak = body.lastIndexOf('\n');
    if (lastBreak > 0) body = body.slice(0, lastBreak);
    const shownTo = from + countLines(body) - 1;
    note =`\n[Only lines ${from}-${shownTo} are shown. Call read_file again with start_line=${shownTo + 1} to continue.]`;
  }
  const range = from === 1 && to === total && !note ? `${total} lines` : `lines ${from}-${to} of ${total}`;
  return { text: `File: ${args.path} (${range})\n${body}${note}`, summary: `Read ${args.path} (${range})` };
}

async function searchText(args, ctx) {
  const { hits, truncated } = await ws.searchText(ctx.root, args.query, { rel: args.path && args.path !== '.' ? args.path : '', regex: Boolean(args.is_regex) });
  if (!hits.length) return { text: `No matches for "${args.query}".`, summary: `Searched "${args.query}" (no matches)` };
  const text = hits.map((h) => `${h.file}:${h.line}: ${h.text}`).join('\n') + (truncated ? '\n[More matches exist. Narrow the search.]' : '');
  return { text, summary: `Searched "${args.query}" (${hits.length}${truncated ? '+' : ''} matches)` };
}

async function findFiles(args, ctx) {
  const files = await ws.findFiles(ctx.root, args.pattern);
  if (!files.length) return { text: `No files match "${args.pattern}".`, summary: `Found no files for "${args.pattern}"` };
  return { text: files.join('\n'), summary: `Found ${files.length} files for "${args.pattern}"` };
}

async function confirmEdit(ctx, action, path) {
  if (!ctx.approveEdit) return true;
  return ctx.approveEdit({ action, path });
}

/**
 * A line such as "// ... rest of the code" that stands in for lines the model
 * did not write out. Saving it would silently delete the real code.
 * Returns the offending line, or ''.
 */
function placeholderLine(text, existing = '') {
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line || line.length > 100) continue;
    const body = line.replace(/^(\/\/+|#+|\/\*+|<!--|--|\{\/\*|\*)\s*/, '').replace(/\s*(\*\/\}?|-->)$/, '').trim();
    if (body === line) continue; // not a comment
    const dots = /\.{3}|…/.test(body);
    const standsIn = (dots && /\b(rest|remaining|remainder|existing|unchanged|previous|same as|other)\b/i.test(body) && /\b(code|file|content|styles?|rules?|functions?|methods?|html|css|script|here|unchanged|before|above|below|remains?|omitted|goes)\b/i.test(body))
      || /^(the )?(rest|remainder) of (the |your )?(code|file|content|styles?|functions?|page|script|html|css)\b/i.test(body)
      || /^(existing|previous|unchanged|other|remaining) (code|content|styles?|functions?|methods?|rules?)\b.*(here|unchanged|remains?|\.{3}|…)/i.test(body);
    if (standsIn && !existing.includes(line)) return line;
  }
  return '';
}

async function writeFile(args, ctx) {
  ws.resolveInside(ctx.root, args.path);
  const existed = await ws.exists(ctx.root, args.path);
  if (existed) {
    const current = await ws.readText(ctx.root, args.path).catch(() => null);
    const stub = current && !current.binary ? placeholderLine(args.content, current.content) : '';
    if (stub) {
      return {
        text: `Not written: the content has a placeholder ("${stub}") where real lines should be, so saving it would delete code from ${args.path}. To change part of the file, use edit_file with only the lines that change. To replace the file, send every line of it.`,
        isError: true,
        summary: `Not written: ${args.path} (placeholder instead of code)`,
      };
    }
  }
  if (!(await confirmEdit(ctx, existed ? 'overwrite' : 'create', args.path))) return { text: 'The user declined this change.', isError: true, summary: `Declined: write ${args.path}` };
  await ctx.checkpoint.capture(args.path);
  await ws.writeText(ctx.root, args.path, args.content);
  ctx.onFileChanged(args.path);
  const lines = countLines(args.content);
  return { text: `${existed ? 'Replaced' : 'Created'} ${args.path} (${lines} lines).`, summary: `${existed ? 'Rewrote' : 'Created'} ${args.path} (${lines} lines)` };
}

const squash = (line) => line.replace(/\s+/g, '');

/**
 * Finds the one place in a file that `oldText` means when it is not there
 * letter for letter. Models often get the spacing wrong, or one line of a
 * longer block. Each step is looser than the last, and a step that finds two
 * places stops the search: a guess between them could edit the wrong section.
 * @returns {{from:number, to:number}|null} line range, `to` exclusive
 */
function locate(fileLines, oldText) {
  const want = oldText.split('\n');
  while (want.length && !want[want.length - 1].trim()) want.pop();
  while (want.length && !want[0].trim()) want.shift();
  if (!want.length) return null;

  // 1. The same lines, indentation and trailing spaces aside.
  const trimmed = want.map((l) => l.trim());
  let hits = [];
  for (let i = 0; i + trimmed.length <= fileLines.length; i++) {
    let ok = true;
    for (let j = 0; j < trimmed.length; j++) if (fileLines[i + j].trim() !== trimmed[j]) { ok = false; break; }
    if (ok) hits.push(i);
  }
  if (hits.length === 1) return { from: hits[0], to: hits[0] + trimmed.length };
  if (hits.length > 1) return null;

  // 2. The same code, spacing inside lines and blank lines aside.
  const wanted = want.map(squash).filter(Boolean);
  const code = [];
  fileLines.forEach((line, i) => { const s = squash(line); if (s) code.push({ s, i }); });
  hits = [];
  for (let i = 0; i + wanted.length <= code.length; i++) {
    let ok = true;
    for (let j = 0; j < wanted.length; j++) if (code[i + j].s !== wanted[j]) { ok = false; break; }
    if (ok) hits.push(i);
  }
  if (hits.length === 1) return { from: code[hits[0]].i, to: code[hits[0] + wanted.length - 1].i + 1 };
  if (hits.length > 1) return null;

  // 3. A block whose first and last lines are right, and at least half of the lines between.
  if (wanted.length < 3 || wanted[0].length < 6) return null;
  const first = wanted[0];
  const last = wanted[wanted.length - 1];
  const middle = wanted.slice(1, -1);
  const shortest = Math.max(3, Math.ceil(wanted.length * 0.7));
  const longest = Math.floor(wanted.length * 1.3) + 1;
  const blocks = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i].s !== first) continue;
    for (let j = i + shortest - 1; j < code.length && j <= i + longest - 1; j++) {
      if (code[j].s !== last) continue;
      const inside = new Set(code.slice(i + 1, j).map((c) => c.s));
      const same = middle.filter((s) => inside.has(s)).length;
      if (same * 2 >= middle.length) blocks.push({ from: code[i].i, to: code[j].i + 1 });
    }
  }
  return blocks.length === 1 ? blocks[0] : null;
}

/** Puts `newText` in place of the located lines, indented like the lines it replaces. */
function looseReplace(content, oldText, newText) {
  const fileLines = content.split('\n');
  const at = locate(fileLines, oldText);
  if (!at) return null;
  const indent = /^\s*/.exec(fileLines[at.from])[0];
  const fresh = newText.trim() ? newText.replace(/^\n+|\n+$/g, '').split('\n') : [];
  const freshIndent = /^\s*/.exec(fresh.find((l) => l.trim()) || '')[0];
  const adjusted = fresh.map((l) => (l.trim() ? indent + (l.startsWith(freshIndent) ? l.slice(freshIndent.length) : l.trimStart()) : l));
  fileLines.splice(at.from, at.to - at.from, ...adjusted);
  return fileLines.join('\n');
}

async function editFile(args, ctx) {
  const file = await ws.readText(ctx.root, args.path);
  if (file.binary) return { text: `${args.path} is a binary file and cannot be edited.`, isError: true, summary: `Could not edit ${args.path}` };
  if (file.truncated) return { text: `${args.path} is too large to edit safely.`, isError: true, summary: `Could not edit ${args.path}` };
  const crlf = file.content.includes('\r\n');
  const content = file.content.replace(/\r\n/g, '\n');
  const oldText = String(args.old_text).replace(/\r\n/g, '\n');
  const newText = String(args.new_text).replace(/\r\n/g, '\n');
  if (!oldText) return { text: 'old_text is empty. To create or replace a whole file use write_file.', isError: true, summary: `Could not edit ${args.path}` };
  const stub = placeholderLine(newText, content);
  if (stub) return { text: `Not edited: new_text has a placeholder ("${stub}") where real lines should be. Send only the lines that change, written out in full.`, isError: true, summary: `Not edited: ${args.path} (placeholder instead of code)` };

  let updated = null;
  const count = content.split(oldText).length - 1;
  if (count === 1 || (count > 1 && args.replace_all)) updated = content.split(oldText).join(newText);
  else if (count > 1) return { text: `old_text matches ${count} places in ${args.path}. Include more surrounding lines so it is unique, or set replace_all.`, isError: true, summary: `Could not edit ${args.path}` };
  else updated = looseReplace(content, oldText, newText);

  if (updated === null) {
    // A model that guessed at the file usually guesses again. Showing it the
    // real text (when the file is short) lets the next attempt succeed.
    const room = Math.min(6000, Math.floor(((ctx.limits && ctx.limits.readChars) || 4000) / 2));
    const shown = content.length <= room
      ? ` This is what ${args.path} contains now:\n\n${content}\n\nCopy the lines to change from it exactly, or replace the whole file with write_file.`
      : ' Read the file with read_file and copy the exact text.';
    return { text: `old_text was not found in ${args.path}.${shown}`, isError: true, summary: `Could not edit ${args.path}` };
  }
  if (updated === content) return { text: 'The edit would not change anything.', isError: true, summary: `No change to ${args.path}` };
  if (!(await confirmEdit(ctx, 'edit', args.path))) return { text: 'The user declined this change.', isError: true, summary: `Declined: edit ${args.path}` };
  await ctx.checkpoint.capture(args.path);
  await ws.writeText(ctx.root, args.path, crlf ? updated.replace(/\n/g, '\r\n') : updated);
  ctx.onFileChanged(args.path);
  return { text: `Edited ${args.path}.`, summary: `Edited ${args.path}` };
}

async function deleteFile(args, ctx) {
  if (!(await ws.exists(ctx.root, args.path))) return { text: `${args.path} does not exist.`, isError: true, summary: `Could not delete ${args.path}` };
  if (!(await confirmEdit(ctx, 'delete', args.path))) return { text: 'The user declined this change.', isError: true, summary: `Declined: delete ${args.path}` };
  await ctx.checkpoint.capture(args.path);
  await ws.remove(ctx.root, args.path);
  ctx.onFileChanged(args.path);
  return { text: `Deleted ${args.path}.`, summary: `Deleted ${args.path}` };
}

function runCommand(args, ctx) {
  return new Promise((resolve) => {
    const started = Date.now();
    let output = '';
    let done = false;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', args.command], { cwd: ctx.root, windowsHide: true });
    const finish = (tail) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
      const head = output.length > 12000 ? `${output.slice(0, 3000)}\n... [output shortened] ...\n${output.slice(-8000)}` : output;
      resolve({ text: `${head.trim() || '(no output)'}\n${tail}`, isError: !/exit code 0\]$/.test(tail), summary: `Ran: ${args.command.slice(0, 80)}` });
    };
    const kill = () => { try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch { child.kill(); } };
    const onAbort = () => { kill(); finish('[stopped by the user]'); };
    const timer = setTimeout(() => { kill(); finish('[stopped: still running after 3 minutes]'); }, 180_000);
    if (ctx.signal) ctx.signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.on('error', (err) => finish(`[could not start: ${err.message}]`));
    child.on('close', (code) => finish(`[finished in ${((Date.now() - started) / 1000).toFixed(1)}s, exit code ${code}]`));
  });
}

const EXECUTORS = { list_dir: listDir, read_file: readFile, search_text: searchText, find_files: findFiles, write_file: writeFile, edit_file: editFile, delete_file: deleteFile };

/**
 * @param {{id:string,name:string,args:object,argsError?:string}} call
 * @param {object} ctx { root, checkpoint, limits, signal, approveEdit, approveCommand, onFileChanged, runProject? }
 */
async function execute(call, ctx) {
  const tool = byName.get(call.name);
  if (!tool) return { text: `Unknown tool "${call.name}". Available tools: ${TOOLS.map((t) => t.name).join(', ')}.`, isError: true, summary: `Unknown tool ${call.name}` };
  if (call.argsError) return { text: `${call.argsError} Send the arguments again as valid JSON.`, isError: true, summary: `Invalid arguments for ${call.name}` };
  const problem = validate(tool, call.args);
  if (problem) return { text: problem, isError: true, summary: `Invalid arguments for ${call.name}` };
  try {
    if (tool.command) {
      if (!(await ctx.approveCommand(call.args.command))) return { text: 'The user did not allow this command.', isError: true, summary: `Declined: ${call.args.command.slice(0, 80)}` };
      return await runCommand(call.args, ctx);
    }
    if (tool.project) {
      if (!ctx.runProject) return { text: 'Running the project is not available here.', isError: true, summary: 'Could not run the project' };
      const outcome = await ctx.runProject(call.args);
      outcome.text = clip(outcome.text, ctx.limits.resultChars);
      return outcome;
    }
    const result = await EXECUTORS[call.name](call.args, ctx);
    result.text = clip(result.text, ctx.limits.resultChars);
    return result;
  } catch (err) {
    const message = err.code === 'ENOENT' ? `No such file or folder: ${call.args.path || ''}` : err.message;
    return { text: message, isError: true, summary: `${call.name} failed` };
  }
}

module.exports = { TOOLS, execute, validate, placeholderLine };
