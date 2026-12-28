'use strict';
// Small line diff (LCS) used to show what the agent changed.

const MAX_CELLS = 4_000_000; // keeps memory bounded on big files

function splitLines(text) {
  if (text == null || text === '') return [];
  return String(text).replace(/\r\n/g, '\n').split('\n');
}

/** Returns [{type: ' '|'+'|'-', text, oldNo, newNo}] */
function diffLines(beforeText, afterText) {
  const a = splitLines(beforeText);
  const b = splitLines(afterText);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const ops = [];
  const n = midA.length;
  const m = midB.length;

  if (n * m > MAX_CELLS) {
    for (const t of midA) ops.push(['-', t]);
    for (const t of midB) ops.push(['+', t]);
  } else if (n || m) {
    const w = m + 1;
    const table = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * w + j] = midA[i] === midB[j]
          ? table[(i + 1) * w + j + 1] + 1
          : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) { ops.push([' ', midA[i]]); i++; j++; }
      else if (table[(i + 1) * w + j] >= table[i * w + j + 1]) { ops.push(['-', midA[i]]); i++; }
      else { ops.push(['+', midB[j]]); j++; }
    }
    while (i < n) ops.push(['-', midA[i++]]);
    while (j < m) ops.push(['+', midB[j++]]);
  }

  const out = [];
  let oldNo = 1;
  let newNo = 1;
  const push = (type, text) => {
    const row = { type, text };
    if (type !== '+') row.oldNo = oldNo++;
    if (type !== '-') row.newNo = newNo++;
    out.push(row);
  };
  for (let k = 0; k < start; k++) push(' ', a[k]);
  for (const [type, text] of ops) push(type, text);
  for (let k = endA; k < a.length; k++) push(' ', a[k]);
  return out;
}

/** Collapses unchanged runs, keeping `context` lines around each change. */
function unified(beforeText, afterText, context = 3) {
  const rows = diffLines(beforeText, afterText);
  let added = 0;
  let removed = 0;
  const keep = new Uint8Array(rows.length);
  rows.forEach((r, idx) => {
    if (r.type === ' ') return;
    if (r.type === '+') added++; else removed++;
    for (let k = Math.max(0, idx - context); k <= Math.min(rows.length - 1, idx + context); k++) keep[k] = 1;
  });
  const hunks = [];
  let current = null;
  rows.forEach((r, idx) => {
    if (!keep[idx]) { current = null; return; }
    if (!current) { current = { lines: [] }; hunks.push(current); }
    current.lines.push(r);
  });
  return { hunks, added, removed };
}

module.exports = { diffLines, unified };
