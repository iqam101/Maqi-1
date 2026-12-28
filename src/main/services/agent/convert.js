'use strict';
// Chats are stored in one neutral format:
//   { role: 'user', content }
//   { role: 'assistant', content, toolCalls?: [{id,name,args}], raw?: {anthropic: [...]} }
//   { role: 'tool', toolCallId, name, content, isError? }
//   { role: 'changes', ... }   (UI only: "the agent changed these files")
// These functions turn that into what each kind of API expects.
const textTools = require('./textTools');

const forModel = (messages) => messages.filter((m) => (m.role === 'user' || m.role === 'tool' || (m.role === 'assistant' && (m.content || (m.toolCalls && m.toolCalls.length)))));

const estimateTokens = (text) => Math.ceil(String(text || '').length / 3.2);

function messageTokens(m) {
  let n = estimateTokens(m.content) + 6;
  for (const c of m.toolCalls || []) n += estimateTokens(JSON.stringify(c.args)) + 12;
  return n;
}

/**
 * Keeps a conversation inside a token budget (needed for small local context
 * windows). Old tool output goes first, then whole old turns. A tool result is
 * never separated from the assistant message that asked for it.
 */
function fitContext(messages, budgetTokens) {
  let list = forModel(messages).map((m) => ({ ...m }));
  const total = () => list.reduce((n, m) => n + messageTokens(m), 0);
  if (total() <= budgetTokens) return list;

  const lastUser = list.map((m) => m.role).lastIndexOf('user');
  for (let i = 0; i < lastUser && total() > budgetTokens; i++) {
    if (list[i].role === 'tool' && list[i].content.length > 200) list[i].content = '[older tool output removed to save memory]';
    if (list[i].role === 'assistant' && list[i].toolCalls) {
      // Copy before changing: these objects are shared with the saved chat.
      list[i].toolCalls = list[i].toolCalls.map((c) => (
        c.name === 'write_file' && c.args && typeof c.args.content === 'string' && c.args.content.length > 200
          ? { ...c, args: { ...c.args, content: '[file content omitted]' } }
          : c
      ));
    }
  }

  while (total() > budgetTokens) {
    const cutoff = list.map((m) => m.role).lastIndexOf('user');
    if (cutoff <= 0) break;
    // Drop the oldest turn: one user message plus everything up to the next one.
    let end = 1;
    while (end < cutoff && list[end].role !== 'user') end++;
    list = list.slice(end);
  }

  if (total() > budgetTokens) {
    // Still too big inside the current turn: shrink its oldest tool results.
    for (let i = 0; i < list.length - 2 && total() > budgetTokens; i++) {
      if (list[i].role === 'tool' && list[i].content.length > 200) list[i].content = '[older tool output removed to save memory]';
    }
  }
  return list;
}

function toOpenAI(messages) {
  const out = [];
  for (const m of forModel(messages)) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content });
    else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.content || '' };
      if (m.toolCalls && m.toolCalls.length) {
        msg.tool_calls = m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args || {}) } }));
      }
      out.push(msg);
    } else out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content || '(no output)' });
  }
  return out;
}

/** Plain-text protocol: tool calls and results become ordinary message text. */
function toText(messages) {
  const out = [];
  const push = (role, content) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content += `\n\n${content}`;
    else out.push({ role, content });
  };
  for (const m of forModel(messages)) {
    if (m.role === 'user') push('user', m.content);
    else if (m.role === 'assistant') push('assistant', [m.content, ...(m.toolCalls || []).map(textTools.render)].filter(Boolean).join('\n\n'));
    else push('user', `<tool_response name="${m.name}">\n${m.content || '(no output)'}\n</tool_response>`);
  }
  return out;
}

function toAnthropic(messages) {
  const out = [];
  for (const m of forModel(messages)) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      let blocks = m.raw && Array.isArray(m.raw.anthropic) ? m.raw.anthropic : null;
      if (!blocks) {
        blocks = [];
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const c of m.toolCalls || []) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args || {} });
      }
      if (blocks.length) out.push({ role: 'assistant', content: blocks });
    } else {
      // All results for one assistant turn must arrive in a single user message.
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content || '(no output)' };
      if (m.isError) block.is_error = true;
      const last = out[out.length - 1];
      if (last && last.role === 'user' && Array.isArray(last.content) && last.content[0] && last.content[0].type === 'tool_result') last.content.push(block);
      else out.push({ role: 'user', content: [block] });
    }
  }
  return out;
}

module.exports = { fitContext, toOpenAI, toText, toAnthropic, estimateTokens };
