'use strict';
// Backend tests that need no Electron, no API key and no model download.
// A tiny fake OpenAI-compatible server plays the part of the model so the
// whole agent loop (stream -> tool calls -> file edits -> undo) is exercised.
// Usage: npm test
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maqi-test-'));
const paths = require('../src/main/paths');
paths.init(path.join(tmp, 'data'));
const store = require('../src/main/store');
store.init();

const { unified } = require('../src/main/services/diff');
const textTools = require('../src/main/services/agent/textTools');
const convert = require('../src/main/services/agent/convert');
const { execute } = require('../src/main/services/agent/tools');
const checkpoints = require('../src/main/services/checkpoints');
const chats = require('../src/main/services/chats');
const ws = require('../src/main/services/workspace');
const { ChatRunner, intent, endsWithRun } = require('../src/main/services/agent/runner');
const { QuickEdit } = require('../src/main/services/agent/quickEdit');
const project = require('../src/main/services/project');
const { ProjectRunner } = require('../src/main/services/preview');
const { isNewer } = require('../src/main/services/updater');
const localModels = require('../src/main/services/localModels');
const github = require('../src/main/services/github');
const git = require('../src/main/services/git');
const { execFileSync } = require('child_process');

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(['ok', name]); } catch (err) { results.push(['FAIL', name, err]); }
}

function makeProject() {
  const dir = fs.mkdtempSync(path.join(tmp, 'project-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'function greet() {\r\n  return "hello";\r\n}\r\nmodule.exports = greet;\r\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n');
  return dir;
}

function toolCtx(root) {
  return {
    root,
    checkpoint: new checkpoints.Recorder('chat_test', root),
    limits: { readChars: 4000, resultChars: 5000 },
    onFileChanged: () => {},
    approveCommand: async () => true,
    approveEdit: null,
  };
}

/** Fake model: replies with the next scripted response for each request. */
function fakeServer(script) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const request = JSON.parse(body || '{}');
      seen.push(request);
      const step = script.shift();
      if (!step) { res.writeHead(500); res.end('{"error":{"message":"script exhausted"}}'); return; }
      if (step.status) { res.writeHead(step.status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: step.message } })); return; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const sendChunk = (delta, finish = null) => res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`);
      const text = step.text || '';
      for (let i = 0; i < text.length; i += 7) sendChunk({ content: text.slice(i, i + 7) });
      if (step.hang) return; // keeps "writing" until the app gives up on it
      if (step.toolCalls) {
        step.toolCalls.forEach((call, index) => {
          // rawArgs sends the argument text as given, e.g. JSON that stops half-way.
          const args = typeof call.rawArgs === 'string' ? call.rawArgs : JSON.stringify(call.args);
          sendChunk({ tool_calls: [{ index, id: `call_${index}`, function: { name: call.name, arguments: args.slice(0, 5) } }] });
          sendChunk({ tool_calls: [{ index, function: { arguments: args.slice(5) } }] });
        });
      }
      sendChunk({}, step.finish || (step.toolCalls ? 'tool_calls' : 'stop'));
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

async function runTurn(runner, events, payload) {
  const done = new Promise((resolve) => { events.onDone = resolve; });
  runner.send(payload);
  await done;
}

(async () => {
  await test('diff counts added and removed lines', () => {
    const d = unified('a\nb\nc\n', 'a\nB\nc\nd\n');
    assert.strictEqual(d.added, 2);
    assert.strictEqual(d.removed, 1);
  });

  await test('text tool parser reads all three block forms', () => {
    const parsed = textTools.parse([
      'Let me look.',
      '<tool_call>\n{"name": "read_file", "arguments": {"path": "src/app.js"}}\n</tool_call>',
      '<write_file path="notes.txt">\nline one\nline two\n</write_file>',
      '<edit_file path="src/app.js">\n<<<<<<< SEARCH\n  return "hello";\n=======\n  return "hi";\n>>>>>>> REPLACE\n</edit_file>',
    ].join('\n'));
    assert.strictEqual(parsed.clean, 'Let me look.');
    assert.deepStrictEqual(parsed.calls.map((c) => c.name), ['read_file', 'write_file', 'edit_file']);
    assert.strictEqual(parsed.calls[1].args.content, 'line one\nline two');
    assert.strictEqual(parsed.calls[2].args.new_text, '  return "hi";');
  });

  await test('stream splitter hides thinking and half-written tool tags', () => {
    assert.deepStrictEqual(textTools.splitStream('<think>hmm'), { reasoning: 'hmm', visible: '' });
    assert.strictEqual(textTools.splitStream('<think>a</think>Hello <tool_ca').visible, 'Hello ');
    assert.strictEqual(textTools.splitStream('x < y and <b>').visible, 'x < y and <b>');
    assert.strictEqual(textTools.splitStream('Done.<tool_call>{"name"').visible, 'Done.');
  });

  await test('tools: read, edit (CRLF kept), write, delete stay inside the project', async () => {
    const root = makeProject();
    const ctx = toolCtx(root);
    const read = await execute({ name: 'read_file', args: { path: 'src/app.js' } }, ctx);
    assert.ok(read.text.includes('return "hello"'));
    const edit = await execute({ name: 'edit_file', args: { path: 'src/app.js', old_text: 'return "hello";', new_text: 'return "hi";' } }, ctx);
    assert.ok(!edit.isError, edit.text);
    const after = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
    assert.ok(after.includes('return "hi";\r\n'), 'CRLF line endings should be preserved');
    const escape = await execute({ name: 'write_file', args: { path: '../outside.txt', content: 'x' } }, ctx);
    assert.ok(escape.isError && /outside the project/.test(escape.text));
    assert.ok(!fs.existsSync(path.join(root, '..', 'outside.txt')));
    const bad = await execute({ name: 'read_file', args: {} }, ctx);
    assert.ok(bad.isError && /Missing required/.test(bad.text));
    const search = await execute({ name: 'search_text', args: { query: 'greet' } }, ctx);
    assert.ok(search.text.includes('src/app.js:1'));
  });

  await test('edit_file tolerates indentation differences', async () => {
    const root = makeProject();
    const ctx = toolCtx(root);
    const edit = await execute({ name: 'edit_file', args: { path: 'src/app.js', old_text: 'return "hello";', new_text: 'return "yo";' } }, ctx);
    assert.ok(!edit.isError);
    const loose = await execute({ name: 'edit_file', args: { path: 'src/app.js', old_text: 'function greet() {\n      return "yo";\n}', new_text: 'function greet() {\n  return "hey";\n}' } }, ctx);
    assert.ok(!loose.isError, loose.text);
    assert.ok(fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8').includes('return "hey";'));
  });

  await test('checkpoint: diff, then undo restores every file', async () => {
    const root = makeProject();
    const ctx = toolCtx(root);
    const original = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
    await execute({ name: 'edit_file', args: { path: 'src/app.js', old_text: '"hello"', new_text: '"bye"' } }, ctx);
    await execute({ name: 'write_file', args: { path: 'new/file.txt', content: 'fresh\n' } }, ctx);
    await execute({ name: 'delete_file', args: { path: 'README.md' } }, ctx);
    const summary = await ctx.checkpoint.finalize();
    assert.deepStrictEqual(summary.files.map((f) => `${f.status}:${f.path}`).sort(), ['added:new/file.txt', 'deleted:README.md', 'modified:src/app.js']);
    const diff = await checkpoints.fileDiff(summary.id, 'src/app.js');
    assert.strictEqual(diff.added, 1);
    assert.strictEqual(diff.removed, 1);
    await checkpoints.undo(summary.id);
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8'), original);
    assert.ok(!fs.existsSync(path.join(root, 'new', 'file.txt')));
    assert.ok(fs.existsSync(path.join(root, 'README.md')));
    assert.strictEqual((await checkpoints.get(summary.id)).state, 'undone');
  });

  await test('context fitting never separates a tool result from its call', () => {
    const big = 'x'.repeat(4000);
    const history = [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'read_file', args: { path: 'f' } }] },
      { role: 'tool', toolCallId: 'a', name: 'read_file', content: big },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'b', name: 'read_file', args: { path: 'g' } }] },
      { role: 'tool', toolCallId: 'b', name: 'read_file', content: big },
    ];
    const fitted = convert.fitContext(history, 1500);
    const openaiForm = convert.toOpenAI(fitted);
    const ids = new Set();
    for (const m of openaiForm) {
      for (const c of m.tool_calls || []) ids.add(c.id);
      if (m.role === 'tool') assert.ok(ids.has(m.tool_call_id), 'orphan tool result');
    }
    assert.strictEqual(fitted[fitted.length - 1].content, big, 'the newest tool result must survive');
    assert.strictEqual(history[2].content, big, 'the stored chat must not be modified');
    const anth = convert.toAnthropic(history);
    assert.strictEqual(anth[2].content[0].type, 'tool_result');
  });

  await test('version comparison and download link handling', () => {
    assert.ok(isNewer('v1.2.0', '1.1.9'));
    assert.ok(!isNewer('1.0.0', '1.0.0'));
    assert.ok(!isNewer('0.9.9', '1.0.0'));
    const spec = localModels.resolveDownload('https://huggingface.co/org/repo/blob/main/model-q4.gguf?download=true');
    assert.strictEqual(spec.url, 'https://huggingface.co/org/repo/resolve/main/model-q4.gguf');
    assert.throws(() => localModels.resolveDownload('https://example.com/page.html'));
  });

  // ---- full agent loop against the fake model -----------------------------------
  const events = { list: [], onDone: null };
  const runtime = { ensure: async () => '', begin() {}, end() {}, settings: () => ({ ctx: 4096, threads: 2 }) };
  const runner = new ChatRunner({
    runtime,
    emit: (chatId, type, data) => {
      events.list.push({ type, ...data });
      if (type === 'approval') runner.answerApproval(chatId, data.requestId, 'allow');
      if (type === 'done' && events.onDone) events.onDone();
    },
  });

  await test('agent loop with native tool calls edits a file and records the change', async () => {
    const root = makeProject();
    const fake = await fakeServer([
      { text: 'I will check the file.', toolCalls: [{ name: 'read_file', args: { path: 'src/app.js' } }] },
      { toolCalls: [{ name: 'edit_file', args: { path: 'src/app.js', old_text: 'return "hello";', new_text: 'return "hello world";' } }] },
      { text: 'Changed the greeting in src/app.js.' },
    ]);
    store.saveProvider({ id: 'fake', name: 'Fake', baseUrl: fake.url, needsKey: false, models: ['fake-model'] });
    const chat = chats.create({});
    events.list = [];
    await runTurn(runner, events, { chatId: chat.id, text: 'Change the greeting', mode: 'agent', modelRef: { providerId: 'fake', model: 'fake-model' }, workspace: root });
    fake.server.close();
    const saved = chats.load(chat.id);
    const roles = saved.messages.map((m) => m.role);
    assert.deepStrictEqual(roles, ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant', 'changes']);
    assert.ok(fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8').includes('hello world'));
    assert.strictEqual(saved.messages[5].content, 'Changed the greeting in src/app.js.');
    assert.ok(fake.seen[0].tools.length >= 8, 'tools should be sent natively');
    assert.strictEqual(fake.seen[2].messages.filter((m) => m.role === 'tool').length, 2);
    assert.ok(events.list.some((e) => e.type === 'delta' && e.text));
    assert.strictEqual(saved.messages[6].files[0].path, 'src/app.js');
  });

  await test('Claude adapter: steps down on 400s, streams, runs a tool and replays it', async () => {
    const root = makeProject();
    const seen = [];
    const sse = (res, events) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); res.end(); };
    const start = { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } };
    const textBlock = (index, text) => [
      { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index }];
    const end = (reason) => [{ type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 9 } }, { type: 'message_stop' }];
    const replies = [
      (res) => { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'fallbacks: unknown field' } })); },
      (res) => { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'thinking: not supported' } })); },
      (res) => sse(res, [start, ...textBlock(0, 'Reading the file.'),
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"src' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '/app.js"}' } },
        { type: 'content_block_stop', index: 1 }, ...end('tool_use')]),
      (res) => sse(res, [start, ...textBlock(0, 'It exports greet.'), ...end('end_turn')]),
    ];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => { seen.push({ url: req.url, key: req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer /, ''), beta: req.headers['anthropic-beta'], body: JSON.parse(body) }); (replies.shift() || ((r) => { r.writeHead(500); r.end('{}'); }))(res); });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    store.saveProvider({ id: 'anthropic', baseUrl: `http://127.0.0.1:${server.address().port}` });
    store.setSecret('anthropic', 'test-key-not-real');
    const chat = chats.create({});
    events.list = [];
    await runTurn(runner, events, { chatId: chat.id, text: 'What does app.js export?', mode: 'agent', modelRef: { providerId: 'anthropic', model: 'claude-test' }, workspace: root });
    server.close();
    store.setSecret('anthropic', '');

    const saved = chats.load(chat.id);
    assert.deepStrictEqual(saved.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant'], JSON.stringify(saved.messages.map((m) => m.error || m.content)));
    assert.strictEqual(saved.messages[3].content, 'It exports greet.');
    assert.strictEqual(seen.length, 4);
    assert.ok(String(seen[0].beta).includes('server-side-fallback') && seen[0].body.fallbacks === 'default' && !('betas' in seen[0].body), 'first try uses refusal fallbacks');
    assert.ok(!seen[1].beta, 'the step-down request carries no beta header');
    assert.strictEqual(seen[0].key, 'test-key-not-real');
    assert.ok(seen[1].body.thinking.type === 'adaptive' && !('fallbacks' in seen[1].body));
    assert.ok(!('thinking' in seen[2].body) && seen[2].body.stream === true && !('temperature' in seen[2].body));
    assert.ok(seen[2].body.tools.every((t) => t.eager_input_streaming === true && t.input_schema));
    // The second turn replays the assistant's tool_use block and answers it.
    const turns = seen[3].body.messages;
    assert.ok(turns.some((m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use' && b.id === 'toolu_1')));
    assert.ok(turns.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_1' && JSON.stringify(b.content).includes('greet'))));
  });

  await test('agent loop falls back to text tools when the server rejects native tools', async () => {
    const root = makeProject();
    const fake = await fakeServer([
      // A 400 is first retried without sampling settings, so it takes two
      // rejections before the runner concludes that tools are the problem.
      { status: 400, message: 'tools are not supported' },
      { status: 400, message: 'tools are not supported' },
      { text: 'Creating it.\n<write_file path="hello.txt">\nhi there\n</write_file>' },
      { text: 'Created hello.txt.' },
    ]);
    store.saveProvider({ id: 'fake2', name: 'Fake 2', baseUrl: fake.url, needsKey: false, models: ['plain-model'] });
    const chat = chats.create({});
    events.list = [];
    await runTurn(runner, events, { chatId: chat.id, text: 'Make hello.txt', mode: 'agent', modelRef: { providerId: 'fake2', model: 'plain-model' }, workspace: root });
    fake.server.close();
    const saved = chats.load(chat.id);
    assert.strictEqual(fs.readFileSync(path.join(root, 'hello.txt'), 'utf8'), 'hi there');
    assert.strictEqual(saved.messages[1].content, 'Creating it.');
    assert.ok(!fake.seen[2].tools, 'the fallback attempt must not send native tools');
    assert.ok(fake.seen[2].messages[0].content.includes('<tool_call>'), 'text protocol should be explained in the system prompt');
    assert.ok(fake.seen[3].messages.some((m) => m.role === 'user' && m.content.includes('<tool_response')));
    assert.ok(!events.list.some((e) => e.type === 'delta' && /write_file/.test(e.text || '')), 'tool blocks must not be streamed to the screen');
  });

  await test('text tool parser: untagged JSON calls, invented results, blocks left open', () => {
    const names = ['list_dir', 'read_file', 'write_file', 'edit_file'];
    // What a small model often writes instead of the tagged form.
    let p = textTools.parse('{"name": "list_dir", "arguments": {"path": "."}}', names);
    assert.strictEqual(p.calls.length, 1);
    assert.strictEqual(p.calls[0].name, 'list_dir');
    assert.deepStrictEqual(p.calls[0].args, { path: '.' });
    assert.strictEqual(p.clean, '');
    p = textTools.parse('{"name": "list_dir", "arguments": {"path": "."}}\n{"name": "read_file", "arguments": {"path": "a.js"}}', names);
    assert.deepStrictEqual(p.calls.map((c) => c.name), ['list_dir', 'read_file']);
    p = textTools.parse('Let me look.\n```json\n{"name": "read_file", "arguments": {"path": "a.js"}}\n```', names);
    assert.strictEqual(p.calls.length, 1);
    assert.strictEqual(p.clean, 'Let me look.');
    // Ordinary JSON in an answer is not a call.
    assert.strictEqual(textTools.parse('{"name": "my-package", "version": "1.0.0"}', names).calls.length, 0);
    assert.strictEqual(textTools.parse('```json\n{"name": "Ada", "age": 3}\n```', names).calls.length, 0);
    assert.strictEqual(textTools.parse('{"name": "list_dir", "arguments": {"path": "."}}').calls.length, 0, 'needs the tool names to be given');

    // A result the model made up is dropped, and never shown while streaming.
    p = textTools.parse('<tool_response name="list_dir">\nsrc/\n</tool_response>\nThere are your files.', names);
    assert.strictEqual(p.calls.length, 0);
    assert.strictEqual(p.clean, '');
    p = textTools.parse('<tool_call>\n{"name": "list_dir", "arguments": {"path": "."}}\n</tool_call>\n<tool_response>\nfake\n</tool_response>', names);
    assert.strictEqual(p.calls.length, 1);
    assert.strictEqual(textTools.splitStream('Checking. <tool_response name="x">made up').visible, 'Checking. ');

    // Blocks whose end never arrived are marked.
    p = textTools.parse('<write_file path="a.txt">\none\n</write_file>\n<write_file path="b.txt">\ntw', names);
    assert.deepStrictEqual(p.calls.map((c) => Boolean(c.incomplete)), [false, true]);
    p = textTools.parse('<edit_file path="a.js">\n<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE\n<<<<<<< SEARCH\nc\n=====', names);
    assert.strictEqual(p.calls.length, 2);
    assert.deepStrictEqual(p.calls[0].args, { path: 'a.js', old_text: 'a', new_text: 'b' });
    assert.ok(!p.calls[0].incomplete && p.calls[1].incomplete);
    p = textTools.parse('<tool_call>\n{"name": "read_file", "arguments": {"pa', names);
    assert.ok(p.calls[0].incomplete);
    assert.strictEqual(p.calls[0].name, 'read_file');
  });

  await test('cut-off reply (text tools): whole steps run, the lost one is sent again', async () => {
    const root = makeProject();
    const fake = await fakeServer([
      {
        finish: 'length',
        text: 'Writing the files.\n<write_file path="one.txt">\nfirst\n</write_file>\n<write_file path="two.txt">\nsecond\n</write_file>\n'
          + '<write_file path="one.txt">\nfirst\n</write_file>\n<write_file path="three.txt">\nthi',
      },
      { text: '<write_file path="three.txt">\nthird\n</write_file>' },
      { text: 'All three files are written.' },
    ]);
    store.saveProvider({ id: 'cut1', name: 'Cut 1', baseUrl: fake.url, needsKey: false, models: ['m'], toolMode: 'text' });
    const chat = chats.create({});
    await runTurn(runner, events, { chatId: chat.id, text: 'Make three files', mode: 'agent', modelRef: { providerId: 'cut1', model: 'm' }, workspace: root });
    fake.server.close();
    const saved = chats.load(chat.id);
    assert.strictEqual(fs.readFileSync(path.join(root, 'one.txt'), 'utf8'), 'first');
    assert.strictEqual(fs.readFileSync(path.join(root, 'two.txt'), 'utf8'), 'second');
    assert.strictEqual(fs.readFileSync(path.join(root, 'three.txt'), 'utf8'), 'third', 'the cut-off file must be written by the retry, not from the partial text');
    const first = saved.messages[1];
    assert.strictEqual(first.toolCalls.length, 3, 'the repeated block is dropped');
    assert.ok(/2 steps ran/.test(first.notice), first.notice);
    const results = saved.messages.filter((m) => m.role === 'tool');
    assert.deepStrictEqual(results.slice(0, 3).map((m) => Boolean(m.isError)), [false, false, true]);
    assert.strictEqual(results[2].summary, 'Cut off: write_file three.txt');
    assert.strictEqual(fake.seen.length, 3, 'the turn carries on without the user asking');
    assert.ok(fake.seen[1].messages.some((m) => m.role === 'user' && /length limit/.test(m.content)));
    assert.deepStrictEqual(fake.seen[0].stop, ['<tool_response']);
    assert.strictEqual(saved.messages[saved.messages.length - 2].content, 'All three files are written.');
  });

  await test('cut-off reply (native tools): whole calls run, the half-written one does not', async () => {
    const root = makeProject();
    const fake = await fakeServer([
      {
        finish: 'length',
        toolCalls: [
          { name: 'write_file', args: { path: 'a.txt', content: 'alpha' } },
          { name: 'write_file', rawArgs: '{"path": "b.txt", "content": "bet' },
        ],
      },
      { toolCalls: [{ name: 'write_file', args: { path: 'b.txt', content: 'beta' } }] },
      { text: 'Done.' },
    ]);
    store.saveProvider({ id: 'cut2', name: 'Cut 2', baseUrl: fake.url, needsKey: false, models: ['m'] });
    const chat = chats.create({});
    await runTurn(runner, events, { chatId: chat.id, text: 'Make two files', mode: 'agent', modelRef: { providerId: 'cut2', model: 'm' }, workspace: root });
    fake.server.close();
    const saved = chats.load(chat.id);
    assert.strictEqual(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'alpha');
    assert.strictEqual(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'beta');
    const results = saved.messages.filter((m) => m.role === 'tool');
    assert.deepStrictEqual(results.map((m) => Boolean(m.isError)), [false, true, false]);
    assert.ok(/1 step ran/.test(saved.messages[1].notice), saved.messages[1].notice);
    // Every call the server made must get an answer on the next request.
    const replay = fake.seen[1].messages;
    assert.strictEqual(replay.filter((m) => m.role === 'tool').length, 2);
    assert.strictEqual(replay.find((m) => m.role === 'assistant').tool_calls.length, 2);
  });

  await test('cut-off reply: gives up after two in a row that complete nothing', async () => {
    const root = makeProject();
    const big = { finish: 'length', text: '<write_file path="big.txt">\nnever finishes' };
    const fake = await fakeServer([big, { ...big }]);
    store.saveProvider({ id: 'cut3', name: 'Cut 3', baseUrl: fake.url, needsKey: false, models: ['m'], toolMode: 'text' });
    const chat = chats.create({});
    await runTurn(runner, events, { chatId: chat.id, text: 'Make a big file', mode: 'agent', modelRef: { providerId: 'cut3', model: 'm' }, workspace: root });
    fake.server.close();
    const saved = chats.load(chat.id);
    assert.strictEqual(fake.seen.length, 2, 'no third attempt');
    assert.ok(!fs.existsSync(path.join(root, 'big.txt')), 'a half-written file is never saved');
    const assistants = saved.messages.filter((m) => m.role === 'assistant');
    assert.ok(/too long for the answer limit/.test(assistants[assistants.length - 1].notice), assistants[assistants.length - 1].notice);
    assert.ok(!saved.messages.some((m) => m.error), 'it stops with an explanation, not an error');
  });

  await test('untagged JSON tool call from a small model is run, not shown as text', async () => {
    const root = makeProject();
    const fake = await fakeServer([
      { text: '{"name": "list_dir", "arguments": {"path": "."}}' },
      { text: 'I can see README.md and the src folder.' },
    ]);
    store.saveProvider({ id: 'bare1', name: 'Bare 1', baseUrl: fake.url, needsKey: false, models: ['m'], toolMode: 'text' });
    const chat = chats.create({});
    await runTurn(runner, events, { chatId: chat.id, text: 'can you see the files', mode: 'agent', modelRef: { providerId: 'bare1', model: 'm' }, workspace: root });
    fake.server.close();
    const saved = chats.load(chat.id);
    assert.strictEqual(saved.messages[1].content, '');
    assert.strictEqual(saved.messages[1].toolCalls[0].name, 'list_dir');
    assert.ok(/README\.md/.test(saved.messages[2].content));
    assert.strictEqual(fake.seen.length, 2);
  });

  await test('a blank reply is tried once more before the user is told', async () => {
    const fake = await fakeServer([{ text: '' }, { text: 'Here I am.' }, { text: '' }, { text: '' }]);
    store.saveProvider({ id: 'blank1', name: 'Blank 1', baseUrl: fake.url, needsKey: false, models: ['m'] });
    const chat = chats.create({});
    await runTurn(runner, events, { chatId: chat.id, text: 'Hi', mode: 'chat', modelRef: { providerId: 'blank1', model: 'm' }, workspace: '' });
    assert.strictEqual(chats.load(chat.id).messages[1].content, 'Here I am.');
    assert.strictEqual(fake.seen.length, 2);
    await runTurn(runner, events, { chatId: chat.id, text: 'Again', mode: 'chat', modelRef: { providerId: 'blank1', model: 'm' }, workspace: '' });
    fake.server.close();
    assert.strictEqual(fake.seen.length, 4, 'one retry, not more');
    assert.ok(/empty answer/.test(chats.load(chat.id).messages[3].notice));
  });

  await test('a failed edit shows the model what the file really contains', async () => {
    const root = makeProject();
    const out = await execute({ id: 'x', name: 'edit_file', args: { path: 'README.md', old_text: '# Something else', new_text: '# New' } }, toolCtx(root));
    assert.ok(out.isError);
    assert.ok(out.text.includes('# Demo'), out.text);
    fs.writeFileSync(path.join(root, 'big.txt'), 'line\n'.repeat(3000));
    const big = await execute({ id: 'y', name: 'edit_file', args: { path: 'big.txt', old_text: 'missing', new_text: 'x' } }, toolCtx(root));
    assert.ok(big.isError && big.text.length < 300, 'a long file is not pasted into the error');
  });

  await test('edit_file finds the section when spacing, blank lines or one line are off', async () => {
    const root = makeProject();
    const file = path.join(root, 'page.css');
    const css = ['.card {', '  color: red;', '', '  padding: 4px;', '  margin: 0;', '}', '', '.title {', '  color: red;', '  font-size: 2em;', '}', ''].join('\n');
    fs.writeFileSync(file, css);
    const ctx = toolCtx(root);
    // Different spacing inside the lines and no blank line: still one clear place.
    const spaced = await execute({ id: '1', name: 'edit_file', args: { path: 'page.css', old_text: '.card{\n color:red;\n padding:4px;', new_text: '.card {\n  color: blue;\n  padding: 4px;' } }, ctx);
    assert.ok(!spaced.isError, spaced.text);
    assert.ok(fs.readFileSync(file, 'utf8').startsWith('.card {\n  color: blue;\n  padding: 4px;\n  margin: 0;\n}'), fs.readFileSync(file, 'utf8'));
    assert.ok(fs.readFileSync(file, 'utf8').includes('.title {\n  color: red;'), 'the other rule is untouched');
    // One line in the middle remembered wrongly: first and last lines pin the block down.
    const anchored = await execute({ id: '2', name: 'edit_file', args: { path: 'page.css', old_text: '.title {\n  color: green;\n  font-size: 2em;\n}', new_text: '.title {\n  color: black;\n  font-size: 3em;\n}' } }, ctx);
    assert.ok(!anchored.isError, anchored.text);
    assert.ok(fs.readFileSync(file, 'utf8').includes('.title {\n  color: black;\n  font-size: 3em;\n}'));
    // Text that could mean two places is refused instead of guessed.
    fs.writeFileSync(file, 'a {\n  color: red;\n}\nb {\n  color:  red;\n}\n');
    const twice = await execute({ id: '3', name: 'edit_file', args: { path: 'page.css', old_text: 'color:red;', new_text: 'color: blue;' } }, ctx);
    assert.ok(twice.isError, 'two candidate places must not be edited');
    assert.ok(fs.readFileSync(file, 'utf8').includes('a {\n  color: red;'));
  });

  await test('a rewrite that swaps code for "rest of the code" is refused', async () => {
    const root = makeProject();
    const ctx = toolCtx(root);
    const before = fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8');
    const cut = await execute({ id: '1', name: 'write_file', args: { path: 'src/app.js', content: 'function greet() {\n  return "hi";\n}\n// ... rest of the code remains unchanged\n' } }, ctx);
    assert.ok(cut.isError && /placeholder/.test(cut.text), cut.text);
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8'), before, 'the file must be left alone');
    const edit = await execute({ id: '2', name: 'edit_file', args: { path: 'src/app.js', old_text: 'return "hello";', new_text: 'return "hi";\n  /* ... existing code ... */' } }, ctx);
    assert.ok(edit.isError && /placeholder/.test(edit.text), edit.text);
    // A new file, and ordinary comments, are not affected.
    const fresh = await execute({ id: '3', name: 'write_file', args: { path: 'notes.js', content: '// ... rest of the code goes here\n' } }, ctx);
    assert.ok(!fresh.isError, fresh.text);
    const normal = await execute({ id: '4', name: 'write_file', args: { path: 'src/app.js', content: '// Says hello to the rest of the team.\nfunction greet() {\n  return "hi";\n}\nmodule.exports = greet;\n' } }, ctx);
    assert.ok(!normal.isError, normal.text);
  });

  await test('the agent is told the project\'s languages and what is installed', async () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, 'index.html'), '<h1>Hi</h1>\n');
    fs.writeFileSync(path.join(root, 'style.css'), 'h1 { color: red; }\n');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ dependencies: { react: '^19.0.0' }, devDependencies: { vite: '^7.0.0' }, scripts: { dev: 'vite', build: 'vite build' } }));
    fs.mkdirSync(path.join(root, 'node_modules', 'left-pad'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'left-pad', 'index.py'), 'x = 1\n');
    const about = await project.describe(root, { fresh: true });
    assert.deepStrictEqual(about.languages.map((l) => l.name).sort(), ['CSS', 'HTML', 'JavaScript']);
    assert.deepStrictEqual(about.frameworks, ['React', 'Vite']);
    assert.ok(about.text.includes('Scripts in package.json: dev, build'));
    assert.ok(about.commands.includes('node'), 'node runs these tests, so it is on the PATH');
    assert.strictEqual(project.languageOf('src/app.tsx'), 'TypeScript');

    const fake = await fakeServer([{ text: 'Nothing to do.' }]);
    store.saveProvider({ id: 'fakeabout', name: 'Fake', baseUrl: fake.url, needsKey: false, models: ['m'] });
    const chat = chats.create({});
    await runTurn(runner, events, { chatId: chat.id, text: 'hello', mode: 'agent', modelRef: { providerId: 'fakeabout', model: 'm' }, workspace: root });
    fake.server.close();
    const system = fake.seen[0].messages[0].content;
    assert.ok(/Languages: .*JavaScript/.test(system) && system.includes('Built with: React, Vite'), system);
    assert.ok(system.includes('Change only the part the request is about'));
  });

  await test('change this part: only the chosen lines are rewritten, then undo restores them', async () => {
    const root = makeProject();
    const file = path.join(root, 'src', 'menu.js');
    const original = 'const items = [];\r\n\r\nfunction add(name) {\r\n    items.push(name);\r\n    return items.length;\r\n}\r\n\r\nmodule.exports = { add };\r\n';
    fs.writeFileSync(file, original);
    // The model answers flush left, as small models tend to; the indentation is put back.
    const fake = await fakeServer([{ text: 'Here you go:\n```js\nitems.push(name.trim());\nreturn items.length;\n```\nDone.' }]);
    store.saveProvider({ id: 'fakeedit', name: 'Fake', baseUrl: fake.url, needsKey: false, models: ['m'] });
    store.set('selected', { providerId: 'fakeedit', model: 'm' });
    const seen = [];
    const quick = new QuickEdit({ runtime, runner, emit: (id, type, data) => seen.push({ id, type, ...data }) });
    const proposal = await quick.propose({ id: 'e1', root, rel: 'src/menu.js', startLine: 4, endLine: 5, instruction: 'trim the name' });
    assert.strictEqual(fs.readFileSync(file, 'utf8'), original, 'proposing writes nothing');
    assert.strictEqual(proposal.content, original.replace('items.push(name);', 'items.push(name.trim());'));
    assert.strictEqual(proposal.diff.added, 1);
    assert.strictEqual(proposal.diff.removed, 1);
    const asked = fake.seen[0].messages[1].content;
    assert.ok(asked.includes('File: src/menu.js (JavaScript)') && asked.includes('lines 4-5') && asked.includes('Instruction: trim the name'), asked);
    assert.ok(asked.includes('function add(name) {') && asked.includes('module.exports'), 'nearby lines are given as context');
    assert.ok(seen.some((e) => e.type === 'status'));

    const summary = await quick.apply({ root, rel: 'src/menu.js', base: proposal.base, content: proposal.content });
    assert.strictEqual(fs.readFileSync(file, 'utf8'), proposal.content);
    assert.strictEqual(summary.files[0].path, 'src/menu.js');
    assert.ok((await checkpoints.listForWorkspace(root)).some((c) => c.id === summary.id && c.state === 'pending'));
    await assert.rejects(quick.apply({ root, rel: 'src/menu.js', base: proposal.base, content: 'x' }), /was changed after/);
    await checkpoints.undo(summary.id);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), original);
    fake.server.close();
  });

  await test('change this part: whole file, and answers that cannot be used change nothing', async () => {
    const root = makeProject();
    const fake = await fakeServer([
      { text: '```md\n# Demo project\n```' },
      { text: '```js\nfunction greet() {\n  return "this never en', finish: 'length' },
      { text: '```js\n// ... rest of the code unchanged\n```' },
      { text: '   ' },
    ]);
    store.saveProvider({ id: 'fakeedit2', name: 'Fake', baseUrl: fake.url, needsKey: false, models: ['m'] });
    store.set('selected', { providerId: 'fakeedit2', model: 'm' });
    const quick = new QuickEdit({ runtime, runner, emit: () => {} });
    const whole = await quick.propose({ id: 'w', root, rel: 'README.md', instruction: 'better title' });
    assert.strictEqual(whole.content, '# Demo project\n', 'the final line break is kept');
    assert.ok(whole.whole);
    await assert.rejects(quick.propose({ id: 'a', root, rel: 'src/app.js', startLine: 1, endLine: 3, instruction: 'x' }), /ran out of room/);
    await assert.rejects(quick.propose({ id: 'b', root, rel: 'src/app.js', startLine: 1, endLine: 3, instruction: 'x' }), /placeholder/);
    await assert.rejects(quick.propose({ id: 'c', root, rel: 'src/app.js', startLine: 1, endLine: 3, instruction: 'x' }), /returned nothing/);
    await assert.rejects(quick.propose({ id: 'd', root, rel: 'src/app.js', instruction: '  ' }), /Say what to change/);
    fake.server.close();
    assert.ok(fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8').includes('return "hello";'));
  });

  await test('restore points: go back to before any change, and undo going back', async () => {
    const root = makeProject();
    const file = path.join(root, 'src', 'app.js');
    const read = () => fs.readFileSync(file, 'utf8');
    const v0 = read();
    const change = async (source, from, to, extra) => {
      const recorder = new checkpoints.Recorder(source === 'agent' ? 'chat_x' : '', root, { source });
      await recorder.capture('src/app.js');
      fs.writeFileSync(file, read().replace(from, to));
      if (extra) { await recorder.capture(extra); fs.writeFileSync(path.join(root, extra), 'new\n'); }
      const summary = await recorder.finalize(source === 'agent' ? 'pending' : 'kept');
      await new Promise((r) => setTimeout(r, 15)); // restore points are ordered by time
      return summary;
    };
    const a = await change('agent', '"hello"', '"one"');
    const v1 = read();
    const b = await change('manual', '"one"', '"two"');
    const c = await change('agent', '"two"', '"three"', 'extra.txt');
    const v3 = read();
    assert.deepStrictEqual((await checkpoints.history(root)).map((h) => h.source), ['agent', 'manual', 'agent']);
    assert.strictEqual((await checkpoints.listForWorkspace(root)).length, 2, 'only the agent changes wait for review');

    // Back to before the hand edit: b and c are reversed, a stays.
    const back = await checkpoints.rollback(root, b.id);
    assert.strictEqual(read(), v1);
    assert.ok(!fs.existsSync(path.join(root, 'extra.txt')), 'a file made after that point is removed');
    assert.deepStrictEqual(back.undone.map((u) => u.id), [c.id, b.id]);
    assert.strictEqual((await checkpoints.get(a.id)).state, 'pending');
    assert.strictEqual(back.summary.source, 'rollback');
    await assert.rejects(checkpoints.rollback(root, c.id), /already at that point/);

    // Undo going back: the files and the states of b and c return.
    const undone = await checkpoints.undo(back.summary.id);
    assert.strictEqual(read(), v3);
    assert.ok(fs.existsSync(path.join(root, 'extra.txt')));
    assert.deepStrictEqual(undone.revived.map((r) => `${r.id}:${r.state}`).sort(), [`${b.id}:kept`, `${c.id}:pending`].sort());

    // All the way back, across the earlier (now undone) going-back entry.
    await new Promise((r) => setTimeout(r, 15));
    const first = await checkpoints.rollback(root, a.id);
    assert.strictEqual(read(), v0);
    assert.strictEqual(first.undone.length, 3);
    assert.strictEqual(first.summary.target, (await checkpoints.get(a.id)).createdAt);
  });

  await test('preview: the folder is served on this PC only, and nothing outside it', async () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, 'index.html'), '<h1>Home</h1>');
    fs.writeFileSync(path.join(root, 'about.html'), '<h1>About</h1>');
    fs.writeFileSync(path.join(root, 'style.css'), 'h1{color:red}');
    fs.writeFileSync(path.join(root, '..', 'secret.txt'), 'secret');
    const runs = new ProjectRunner();
    const plan = await runs.suggest(root);
    assert.deepStrictEqual(plan.options.map((o) => `${o.kind}:${o.entry || o.command}`), ['static:index.html']);
    const status = await runs.start({ root, kind: 'static', entry: 'index.html' });
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/$/.test(status.url), status.url);
    assert.strictEqual(status.state, 'running');
    const get = (pathname, host) => new Promise((resolve, reject) => {
      const u = new URL(status.url);
      const req = http.request({ host: '127.0.0.1', port: u.port, path: pathname, headers: host ? { Host: host } : {} }, (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body }));
      });
      req.on('error', reject);
      req.end();
    });
    const home = await get('/');
    assert.ok(home.status === 200 && home.body === '<h1>Home</h1>' && /text\/html/.test(home.type));
    assert.strictEqual((await get('/about')).body, '<h1>About</h1>', 'a page works without its .html');
    assert.ok(/text\/css/.test((await get('/style.css')).type));
    assert.strictEqual((await get('/missing.html')).status, 404);
    const escape = await get('/..%2fsecret.txt');
    assert.ok(escape.status === 403 && escape.body === 'Forbidden', `${escape.status} ${escape.body}`);
    assert.strictEqual((await get('/', 'evil.example')).status, 403, 'a made-up host name is refused');
    await runs.stop();
    assert.strictEqual(runs.status().state, 'stopped');
    await assert.rejects(get('/'), 'the server is gone after Stop');
  });

  await test('preview: a start command runs, its address is found, and Stop ends it', async () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { dev: 'node server.js' }, dependencies: { 'left-pad': '1.0.0' } }));
    fs.writeFileSync(path.join(root, 'server.js'), 'require("http").createServer((q, s) => s.end("up")).listen(0, "127.0.0.1", function () { console.log("  Local:   http://0.0.0.0:" + this.address().port + "/"); });\n');
    const runs = new ProjectRunner();
    const plan = await runs.suggest(root);
    assert.strictEqual(plan.options[0].command, 'npm run dev');
    assert.strictEqual(plan.install.command, 'npm install', 'packages are not downloaded yet');
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no address after 40 s: ${runs.status().log}`)), 40000);
      runs.on('update', (s) => { if (s.url || s.state === 'failed') { clearTimeout(timer); resolve(s); } });
    });
    await runs.start({ root, kind: 'command', command: 'node server.js' });
    const status = await ready;
    assert.strictEqual(status.state, 'running', status.log);
    assert.ok(/^http:\/\/localhost:\d+\/$/.test(status.url), status.url);
    assert.strictEqual(await (await fetch(status.url.replace('localhost', '127.0.0.1'))).text(), 'up');
    await runs.stop();
    assert.strictEqual(runs.status().state, 'stopped');
    await assert.rejects(fetch(status.url.replace('localhost', '127.0.0.1')), 'the project is no longer running');
    await assert.rejects(runs.start({ root, kind: 'command', command: '  ' }), /Type the command/);
  });

  await test('"run" and "stop it" are understood, longer requests are left to the model', () => {
    for (const text of ['run', 'Run it', 'run the app', 'RUN IT LOCALLY', 'start the server', 'please run it', 'ok run it now', 'preview', 'launch the site', 'test it', 'run it in the browser', 'open the app', 'Run it to test.', 'run my project']) assert.strictEqual(intent(text), 'start', text);
    for (const text of ['stop it', 'stop the server', 'close the app', 'Kill the preview.']) assert.strictEqual(intent(text), 'stop', text);
    for (const text of ['run the tests', 'run npm install', 'fix the header then run it', 'test', 'open', 'stop', 'how do I run it?', 'start a new file called app.js', 'running', 'open index.html', '']) assert.strictEqual(intent(text), '', text);
  });

  await test('the next message interrupts the work in progress and is handled next', async () => {
    const root = makeProject();
    const fake = await fakeServer([
      { toolCalls: [{ name: 'edit_file', args: { path: 'src/app.js', old_text: '"hello"', new_text: '"first"' } }] },
      { text: 'Now I will carry on with a long', hang: true },
      { text: 'Doing the second thing instead.' },
    ]);
    store.saveProvider({ id: 'fakeint', name: 'Fake', baseUrl: fake.url, needsKey: false, models: ['m'] });
    const chat = chats.create({});
    const payload = { chatId: chat.id, mode: 'agent', modelRef: { providerId: 'fakeint', model: 'm' }, workspace: root };
    events.list = [];
    let dones = 0;
    const finished = new Promise((resolve) => { events.onDone = () => { if (++dones === 2) resolve(); }; });
    await runner.send({ ...payload, text: 'Do the first thing' });
    // Wait until the second reply is being written, then send the next step.
    for (let i = 0; i < 200 && !(fake.seen.length === 2 && events.list.some((e) => e.type === 'delta' && /carry on/.test(e.text))); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(runner.isRunning(chat.id), 'the first turn is still working');
    await runner.send({ ...payload, text: 'Do the second thing' });
    await finished;
    fake.server.close();
    const saved = chats.load(chat.id);
    assert.deepStrictEqual(saved.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant', 'changes', 'user', 'assistant'], JSON.stringify(saved.messages.map((m) => m.error || m.content)));
    const cut = saved.messages[3];
    assert.ok(cut.stopped && cut.interrupted && /carry on/.test(cut.content), 'what was written so far is kept and marked');
    assert.strictEqual(saved.messages[4].files[0].path, 'src/app.js', 'the edit made before the interruption gets its own card');
    assert.strictEqual(saved.messages[6].content, 'Doing the second thing instead.');
    const sent = fake.seen[2].messages.filter((m) => m.role === 'user').map((m) => m.content);
    assert.deepStrictEqual(sent, ['Do the first thing', 'Do the second thing'], 'the model sees both requests');
    assert.ok(!runner.isRunning(chat.id));
  });

  await test('run: the agent starts the project and hears whether the page answered', async () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>Shop front</title><h1>Hi</h1>');
    runner.preview = new ProjectRunner();
    const fake = await fakeServer([{ toolCalls: [{ name: 'run_project', args: {} }] }, { text: 'It is running.' }]);
    store.saveProvider({ id: 'fakerun', name: 'Fake', baseUrl: fake.url, needsKey: false, models: ['m'] });
    const chat = chats.create({});
    events.list = [];
    await runTurn(runner, events, { chatId: chat.id, text: 'Fix the title and run it so I can check', mode: 'agent', modelRef: { providerId: 'fakerun', model: 'm' }, workspace: root });
    fake.server.close();
    let saved = chats.load(chat.id);
    assert.deepStrictEqual(saved.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'preview', 'assistant']);
    const result = saved.messages[2];
    assert.ok(!result.isError && /running at http:\/\/127\.0\.0\.1:\d+\//.test(result.content) && /HTTP 200/.test(result.content) && /title "Shop front"/.test(result.content), result.content);
    const card = saved.messages[3];
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/$/.test(card.url) && card.http === 200 && !card.auto);
    assert.ok(fake.seen[1].messages.every((m) => ['system', 'user', 'assistant', 'tool'].includes(m.role)), 'the card is not sent to the model');
    assert.strictEqual(runner.preview.status().state, 'running');

    // The user types "stop it", then "run": done by the app, with no model at all.
    const turn = (text, action) => { const done = new Promise((resolve) => { events.onDone = resolve; }); return runner.quick({ chatId: chat.id, text, action, workspace: root }).then(() => done); };
    await turn('stop it', 'stop');
    assert.strictEqual(runner.preview.status().state, 'stopped');
    await turn('run', 'start');
    saved = chats.load(chat.id);
    const last = saved.messages.slice(-5).map((m) => `${m.role}:${m.role === 'preview' ? (m.auto ? 'auto' : '') : m.content.slice(0, 26)}`);
    assert.deepStrictEqual(last, ['user:stop it', 'assistant:Stopped the project.', 'user:run', 'assistant:The project is running at ', 'preview:auto']);
    assert.strictEqual(runner.preview.status().state, 'running');
    assert.strictEqual(fake.seen.length, 2, 'no model call was made for "run"');
    await runner.preview.stop();

    // Packages missing: said plainly instead of starting something that cannot work.
    const other = makeProject();
    fs.writeFileSync(path.join(other, 'package.json'), JSON.stringify({ scripts: { dev: 'node server.js' }, dependencies: { 'left-pad': '1.0.0' } }));
    const blocked = await runner.runProject(other, { controller: new AbortController(), approvals: new Map(), always: {} }, { ask: false });
    assert.ok(blocked.isError && /npm install/.test(blocked.text) && /not downloaded/.test(blocked.userText), blocked.text);
    assert.deepStrictEqual([blocked.card.state, blocked.card.command], ['install', 'npm install'], 'the chat shows the one step that is missing');
    assert.notStrictEqual(runner.preview.status().state, 'running');
    runner.preview = null;
  });

  await test('run: everyday ways of saying it, with the project\'s own name', () => {
    const name = 'deen-leather-pos';
    for (const text of ['ok run the system', 'run the system', 'Run the POS', 'run deen-leather-pos', 'run deen leather pos', 'run the software', 'ok now run the whole system locally', 'can you run the pos system', 'lets run it', 'run everything', 'launch my website', 'start up the dev server', 'run the admin portal', 'please run the project so i can see it', 'Yes, run it!']) assert.strictEqual(intent(text, name), 'start', text);
    for (const text of ['ok stop the system', 'turn off the server', 'kill it']) assert.strictEqual(intent(text, name), 'stop', text);
    for (const text of ['run the tests', 'run the migration', 'run the build', 'test this function', 'open the file', 'start working on the header', 'run eslint', 'how do i run the system', 'run the system and fix the errors', 'start a new feature', 'show me the code']) assert.strictEqual(intent(text, name), '', text);
    assert.strictEqual(intent('run some-other-thing', name), '', 'only this project\'s name counts');
    for (const [text, want] of [['fix the header, then run the system', true], ['add the slider and run it', true], ['Add the expenses page. Run the app', true], ['run the tests and fix them', false], ['fix the header', false], ['run it', false]]) assert.strictEqual(endsWithRun(text, name), want, text);
  });

  await test('run: a page and the API it talks to are started together and stopped together', async () => {
    const root = makeProject();
    const serve = (reply, extra) => `const s = require('http').createServer((q, r) => r.end(${JSON.stringify(reply)})); s.listen(0, '127.0.0.1', () => { ${extra} });`;
    fs.writeFileSync(path.join(root, 'page.js'), serve('<title>Till</title>', 'console.log("  Local:   http://localhost:" + s.address().port + "/")'));
    fs.writeFileSync(path.join(root, 'api.js'), serve('api ok', 'require("fs").writeFileSync("api.port", String(s.address().port)); console.log("Ready on http://127.0.0.1:" + s.address().port)'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { dev: 'node page.js', 'dev:api': 'node api.js', build: 'echo build', test: 'echo test' } }));
    const runs = new ProjectRunner();
    const plan = await runs.suggest(root);
    const [both, only] = plan.options;
    assert.deepStrictEqual([both.command, both.companions, only.command, only.companions], ['npm run dev', ['npm run dev:api'], 'npm run dev', undefined], JSON.stringify(plan.options));
    assert.ok(/dev \+ dev:api/.test(both.label) && /only the page/.test(only.label), `${both.label} | ${only.label}`);
    assert.strictEqual(plan.install, null);

    // A script that already starts everything is left alone.
    const solo = makeProject();
    fs.writeFileSync(path.join(solo, 'package.json'), JSON.stringify({ scripts: { dev: 'concurrently "vite" "npm run dev:api"', 'dev:api': 'wrangler dev' } }));
    assert.strictEqual((await runs.suggest(solo)).options[0].companions, undefined);

    // The app one folder down, and a plain Node server file.
    const nested = makeProject();
    fs.mkdirSync(path.join(nested, 'frontend'));
    fs.writeFileSync(path.join(nested, 'frontend', 'package.json'), JSON.stringify({ scripts: { dev: 'vite' }, devDependencies: { vite: '5' } }));
    const deep = await runs.suggest(nested);
    assert.strictEqual(deep.options[0].command, 'cd frontend; npm run dev');
    assert.strictEqual(deep.install.command, 'cd frontend; npm install');
    const plainNode = makeProject();
    fs.writeFileSync(path.join(plainNode, 'package.json'), JSON.stringify({ name: 'x', main: 'server.js' }));
    fs.writeFileSync(path.join(plainNode, 'server.js'), '');
    assert.strictEqual((await runs.suggest(plainNode)).options[0].command, 'node server.js');

    if (both.missing) return; // no Node.js on this machine: nothing more can be started
    runner.preview = runs;
    try {
    const outcome = await runner.runProject(root, { controller: new AbortController(), approvals: new Map(), always: {} }, { ask: false });
    assert.ok(!outcome.isError && /"npm run dev:api" is running next to it/.test(outcome.userText) && /title "Till"/.test(outcome.userText), outcome.text);
    assert.deepStrictEqual(outcome.card.parts, ['npm run dev:api']);
    let status = runs.status();
    assert.ok(/^http:\/\/localhost:\d+\/$/.test(status.url), `the page's address is used, not the API's: ${status.url}`);
    for (let i = 0; i < 200 && !fs.existsSync(path.join(root, 'api.port')); i++) await new Promise((r) => setTimeout(r, 50));
    const api = `http://127.0.0.1:${fs.readFileSync(path.join(root, 'api.port'), 'utf8')}/`;
    assert.strictEqual(await (await fetch(api)).text(), 'api ok');
    assert.notStrictEqual(status.url.replace('localhost', '127.0.0.1'), api);
    await runs.stop();
    for (let i = 0; i < 100; i++) { try { await fetch(api); await new Promise((r) => setTimeout(r, 100)); } catch { break; } }
    await assert.rejects(fetch(api), 'the API is stopped with the page');
    await assert.rejects(fetch(status.url.replace('localhost', '127.0.0.1')));

    // The API dies at once: the page still runs, and that is said.
    fs.writeFileSync(path.join(root, 'api.js'), 'console.error("D1 database is not set up"); process.exit(3);');
    const half = await runner.runProject(root, { controller: new AbortController(), approvals: new Map(), always: {} }, { ask: false });
    for (let i = 0; i < 200 && runs.status().parts[0].state !== 'failed'; i++) await new Promise((r) => setTimeout(r, 50));
    status = runs.status();
    assert.strictEqual(status.state, 'running');
    assert.strictEqual(status.parts[0].state, 'failed');
    assert.ok(/\[dev:api\].*D1 database is not set up/.test(status.log), status.log);
    assert.ok(half.card && half.card.url, half.text);
    } finally {
      await runs.stop(); // also when a check above fails, so nothing is left running
      runner.preview = null;
    }
  });

  await test('run: projects in any common language are recognised', async () => {
    const runs = new ProjectRunner();
    const first = async (files) => {
      const root = fs.mkdtempSync(path.join(tmp, 'lang-'));
      for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
      }
      const plan = await runs.suggest(root);
      return plan.options.map((o) => (o.kind === 'static' ? `html:${o.entry}` : o.command + (o.companions ? ` + ${o.companions.join(' + ')}` : '')));
    };
    const py = project.installedCommands().includes('python') ? 'python' : 'py';
    const cases = [
      ['Django', { 'manage.py': '' }, `${py} manage.py runserver`],
      ['Flask with its own run()', { 'app.py': 'from flask import Flask\napp = Flask(__name__)\napp.run(port=5000)\n' }, `${py} app.py`],
      ['Flask without run()', { 'app.py': 'from flask import Flask\napp = Flask(__name__)\n' }, `${py} -m flask --app app run --port {port}`],
      ['FastAPI', { 'main.py': 'from fastapi import FastAPI\napi = FastAPI()\n' }, `${py} -m uvicorn main:api --reload --port {port}`],
      ['Streamlit', { 'dash.py': 'import streamlit as st\nst.title("x")\n' }, `${py} -m streamlit run dash.py --server.headless true --server.port {port}`],
      ['Python script', { 'main.py': 'print("hi")\n' }, `${py} main.py`],
      ['Laravel', { artisan: '', 'public/index.php': '<?php' }, 'php artisan serve'],
      ['PHP', { 'index.php': '<?php' }, 'php -S 127.0.0.1:{port}'],
      ['Rails', { Gemfile: 'source "https://rubygems.org"\ngem "rails", "~> 7"\n' }, 'bundle exec rails server'],
      ['.NET', { 'Shop.csproj': '<Project />' }, 'dotnet run'],
      ['.NET solution', { 'Shop.sln': '', 'src/Shop.Web/Shop.Web.csproj': '<Project />' }, 'dotnet run --project "src/Shop.Web/Shop.Web.csproj"'],
      ['Go', { 'go.mod': 'module shop', 'main.go': 'package main' }, 'go run .'],
      ['Go in cmd/', { 'go.mod': 'module shop', 'cmd/server/main.go': 'package main' }, 'go run ./cmd/server'],
      ['Rust', { 'Cargo.toml': '[package]\nname = "shop"' }, 'cargo run'],
      ['Spring Boot (Maven wrapper)', { 'pom.xml': '<artifactId>spring-boot-starter-web</artifactId>', 'mvnw.cmd': '' }, '.\\mvnw.cmd spring-boot:run'],
      ['Gradle', { 'build.gradle': 'plugins { id "application" }', 'gradlew.bat': '' }, '.\\gradlew.bat run'],
      ['Deno', { 'deno.json': '{"tasks":{"dev":"deno run -A main.ts"}}' }, 'deno task dev'],
      ['Flutter', { 'pubspec.yaml': 'name: shop\nflutter:\n  uses-material-design: true\n' }, 'flutter run -d web-server --web-port {port}'],
      ['Docker Compose', { 'compose.yaml': 'services: {}' }, 'docker compose up'],
      ['its own start file', { 'start.bat': '@echo off', 'main.py': 'print(1)' }, '.\\start.bat'],
      ['pnpm', { 'package.json': '{"scripts":{"dev":"vite"}}', 'pnpm-lock.yaml': '' }, project.installedCommands().includes('pnpm') ? 'pnpm run dev' : 'npm run dev'],
      ['Node server file', { 'server.js': 'require("http").createServer().listen(3000)' }, 'node server.js'],
      ['page and Django side by side', { 'manage.py': '', 'frontend/package.json': '{"scripts":{"dev":"vite"}}' }, `cd frontend; npm run dev + ${py} manage.py runserver`],
      ['page and API in two folders', { 'client/package.json': '{"scripts":{"start":"react-scripts start"}}', 'server/package.json': '{"scripts":{"dev":"nodemon index.js"}}' }, 'cd client; npm start + cd server; npm run dev'],
      ['plain HTML', { 'index.html': '<h1>x</h1>' }, 'html:index.html'],
    ];
    for (const [name, files, want] of cases) assert.strictEqual((await first(files))[0], want, name);
    // A page next to a script: the page is shown, the script is still offered.
    assert.deepStrictEqual(await first({ 'index.html': '<h1>x</h1>', 'main.py': 'print(1)' }), ['html:index.html', `${py} main.py`]);
    assert.deepStrictEqual(await first({ 'notes.txt': 'nothing to run' }), []);

    // Servers that only name their port.
    const found = (line) => { const run = { url: '', state: 'starting' }; runs.findUrl(run, line); return run.url; };
    assert.strictEqual(found('Tomcat started on port 8080 (http) with context path \'/\''), 'http://localhost:8080/');
    assert.strictEqual(found('Listening on :3000'), 'http://localhost:3000/');
    assert.strictEqual(found('Now listening on: http://localhost:5123'), 'http://localhost:5123');
    assert.strictEqual(found('database system is ready, listening on port 5432'), '');
    assert.strictEqual(found('Compiling started at 10:30:45'), '');
  });

  await test('run: a script that runs and ends is a result, not a failure', async () => {
    const root = fs.mkdtempSync(path.join(tmp, 'script-'));
    fs.writeFileSync(path.join(root, 'main.js'), 'console.log("Total: " + (19 + 23));\n');
    runner.preview = new ProjectRunner();
    const chat = chats.create({});
    events.list = [];
    const done = new Promise((resolve) => { events.onDone = resolve; });
    await runner.quick({ chatId: chat.id, text: 'Run the project', action: 'start', workspace: root });
    await done;
    const saved = chats.load(chat.id);
    assert.deepStrictEqual(saved.messages.map((m) => m.role), ['user', 'assistant'], 'nothing is left running, so there is no card');
    assert.ok(/`node main\.js` ran and finished/.test(saved.messages[1].content) && /Total: 42/.test(saved.messages[1].content), saved.messages[1].content);
    assert.strictEqual(runner.preview.status().state, 'stopped');
    runner.preview = null;
  });

  await test('run: when the model says it cannot run code, the app runs the project anyway', async () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>Shop front</title><h1>Hi</h1>');
    runner.preview = new ProjectRunner();
    const fake = await fakeServer([
      { toolCalls: [{ name: 'edit_file', args: { path: 'src/app.js', old_text: '"hello"', new_text: '"hi"' } }] },
      { text: 'I changed the greeting. I\'m sorry, but as an AI language model, I am not able to run or execute code.' },
      { text: 'All good.' },
    ]);
    store.saveProvider({ id: 'fakerefuse', name: 'Fake', baseUrl: fake.url, needsKey: false, models: ['m'] });
    const chat = chats.create({});
    events.list = [];
    const payload = { chatId: chat.id, mode: 'agent', modelRef: { providerId: 'fakerefuse', model: 'm' }, workspace: root };
    await runTurn(runner, events, { ...payload, text: 'Change the greeting, then run the system' });
    let saved = chats.load(chat.id);
    assert.deepStrictEqual(saved.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant', 'assistant', 'preview', 'changes'], JSON.stringify(saved.messages.map((m) => m.content || m.role)));
    assert.ok(/^The project is running at http:\/\/127\.0\.0\.1:\d+\//.test(saved.messages[4].content), saved.messages[4].content);
    assert.ok(saved.messages[5].auto && saved.messages[5].http === 200);
    assert.strictEqual(runner.preview.status().state, 'running');
    await runner.preview.stop();

    // A request that does not ask for it starts nothing.
    await runTurn(runner, events, { ...payload, text: 'Is it fine now?' });
    fake.server.close();
    saved = chats.load(chat.id);
    assert.strictEqual(saved.messages[saved.messages.length - 1].content, 'All good.');
    assert.notStrictEqual(runner.preview.status().state, 'running');
    runner.preview = null;
  });

  await test('plain chat works and a provider error is shown, not thrown', async () => {
    const fake = await fakeServer([{ text: 'Hello!' }, { status: 401, message: 'bad key' }]);
    store.saveProvider({ id: 'fake3', name: 'Fake 3', baseUrl: fake.url, needsKey: false, models: ['m'] });
    const chat = chats.create({});
    await runTurn(runner, events, { chatId: chat.id, text: 'Hi', mode: 'chat', modelRef: { providerId: 'fake3', model: 'm' }, workspace: '' });
    await runTurn(runner, events, { chatId: chat.id, text: 'Again', mode: 'chat', modelRef: { providerId: 'fake3', model: 'm' }, workspace: '' });
    fake.server.close();
    const saved = chats.load(chat.id);
    assert.strictEqual(saved.messages[1].content, 'Hello!');
    assert.ok(/API key was rejected/.test(saved.messages[3].error));
    assert.strictEqual(saved.title, 'Hi');
    assert.ok(chats.list().some((c) => c.id === chat.id));
  });

  await test('workspace overview skips dependency folders', async () => {
    const root = makeProject();
    fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), 'x');
    const overview = await ws.overview(root);
    assert.ok(overview.includes('node_modules/') && !overview.includes('pkg'));
    assert.deepStrictEqual(await ws.findFiles(root, '*.js'), ['src/app.js']);
  });

  await test('a file with a byte-order mark reads clean and keeps its mark when edited', async () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, 'page.html'), '\uFEFF<h1>Hi</h1>\n');
    const ctx = toolCtx(root);
    assert.ok(!(await ws.readText(root, 'page.html')).content.startsWith('\uFEFF'));
    const edited = await execute({ id: '1', name: 'edit_file', args: { path: 'page.html', old_text: '<h1>Hi</h1>', new_text: '<h1>Hello</h1>' } }, ctx);
    assert.ok(!edited.isError, edited.text);
    assert.strictEqual(fs.readFileSync(path.join(root, 'page.html'), 'utf8'), '\uFEFF<h1>Hello</h1>\n');
  });

  await test('run_command reports success and failure correctly', async () => {
    const root = makeProject();
    const good = await execute({ id: '1', name: 'run_command', args: { command: 'Write-Output works' } }, toolCtx(root));
    assert.ok(!good.isError && good.text.includes('works'), good.text);
    const bad = await execute({ id: '2', name: 'run_command', args: { command: 'exit 3' } }, toolCtx(root));
    assert.ok(bad.isError && bad.text.includes('exit code 3'), bad.text);
  });

  await test('repository addresses are understood in every common form', () => {
    const want = { name: 'Maqi-1', url: 'https://github.com/Iqam101/Maqi-1.git', github: true };
    for (const form of ['Iqam101/Maqi-1', 'https://github.com/Iqam101/Maqi-1', 'https://github.com/Iqam101/Maqi-1.git', 'git@github.com:Iqam101/Maqi-1.git', 'https://github.com/Iqam101/Maqi-1/tree/main/src']) {
      assert.deepStrictEqual(github.parseRepo(form), want, form);
    }
    assert.strictEqual(github.parseRepo('https://gitlab.com/group/site.git').github, false);
    assert.throws(() => github.parseRepo('https://user:secret@github.com/a/b'));
    assert.throws(() => github.parseRepo('not a repo'));
  });

  await test('git: clone, commit with the account identity, push, pull', async () => {
    if (!(await git.available())) return; // git is optional on the user's PC
    const quiet = { cwd: tmp, stdio: 'ignore' };
    const remote = path.join(tmp, 'remote.git');
    const seed = path.join(tmp, 'seed');
    execFileSync('git', ['init', '--bare', '-b', 'main', remote], quiet);
    execFileSync('git', ['clone', remote, seed], quiet);
    fs.writeFileSync(path.join(seed, 'README.md'), '# Seed\n');
    execFileSync('git', ['add', '-A'], { ...quiet, cwd: seed });
    execFileSync('git', ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-m', 'first'], { ...quiet, cwd: seed });
    execFileSync('git', ['push', '-u', 'origin', 'HEAD:main'], { ...quiet, cwd: seed });

    const work = path.join(tmp, 'work');
    const phases = [];
    await git.clone(remote, work, { onProgress: (p) => phases.push(p.phase) });
    assert.ok(fs.existsSync(path.join(work, 'README.md')));
    // Make sure the fallback identity is what gets used, whatever this PC has configured.
    fs.writeFileSync(path.join(work, 'new.txt'), 'hello\n');
    let info = await git.commit(work, 'Add new.txt', null, { name: 'Tester', email: '1+tester@users.noreply.github.com' });
    assert.strictEqual(info.ahead, 1);
    assert.strictEqual(info.changes.length, 0);
    info = await git.push(work, '');
    assert.strictEqual(info.ahead, 0);
    info = await git.pull(work, '');
    assert.strictEqual(info.behind, 0);
    await assert.rejects(() => git.commit(work, 'again', null, null), /nothing new to commit/);
  });

  let failed = 0;
  for (const [status, name, err] of results) {
    console.log(`${status === 'ok' ? 'ok  ' : 'FAIL'} ${name}`);
    if (err) { failed++; console.log(`     ${err.stack.split('\n').slice(0, 4).join('\n     ')}`); }
  }
  console.log(failed ? `\n${failed} of ${results.length} tests failed.` : `\nAll ${results.length} tests passed.`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})();
