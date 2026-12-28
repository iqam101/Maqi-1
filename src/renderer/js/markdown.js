// Markdown -> HTML for chat messages. Model output is untrusted, so every
// piece of text is HTML-escaped first and only a fixed set of tags is ever
// produced. Links are limited to http(s). (The page's CSP also blocks scripts.)

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ESC[c]);

const KEYWORDS = 'abstract|as|async|await|break|case|catch|class|const|continue|def|default|del|do|elif|else|enum|except|export|extends|false|False|finally|fn|for|from|func|function|if|impl|implements|import|in|interface|is|lambda|let|match|mut|new|nil|None|not|null|or|and|package|pass|private|protected|pub|public|raise|return|self|static|struct|super|switch|this|throw|trait|true|True|try|type|typeof|undefined|use|var|void|while|with|yield';
const HASH_LANGS = /^(py|python|sh|bash|shell|zsh|yaml|yml|toml|rb|ruby|ps1|powershell|r|dockerfile|makefile|ini|conf|perl|pl|gitignore|env)$/;
const PLAIN_LANGS = /^(|text|txt|plain|md|markdown|log|output|console|diff)$/;
const MARKUP_LANGS = /^(html|xml|svg|vue|xhtml)$/;

const RE_C = new RegExp(`(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)|("(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\`)|\\b(\\d+(?:\\.\\d+)?)\\b|\\b(${KEYWORDS})\\b`, 'g');
const RE_HASH = new RegExp(`(#[^\\n]*)|("(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*')|\\b(\\d+(?:\\.\\d+)?)\\b|\\b(${KEYWORDS})\\b`, 'g');
const RE_MARKUP = /(<!--[\s\S]*?-->)|("(?:[^"\n])*"|'(?:[^'\n])*')|(<\/?[\w:-]+|\/?>)/g;

/** Lightweight syntax colouring: comments, strings, numbers, keywords. */
export function highlight(code, lang = '') {
  const language = String(lang).toLowerCase();
  if (code.length > 80000 || PLAIN_LANGS.test(language)) return escapeHtml(code);
  const markup = MARKUP_LANGS.test(language);
  const re = markup ? RE_MARKUP : HASH_LANGS.test(language) ? RE_HASH : RE_C;
  re.lastIndex = 0;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(code))) {
    out += escapeHtml(code.slice(last, m.index));
    const cls = m[1] ? 'tok-com' : m[2] ? 'tok-str' : m[3] ? (markup ? 'tok-key' : 'tok-num') : 'tok-key';
    out += `<span class="${cls}">${escapeHtml(m[0])}</span>`;
    last = m.index + m[0].length;
    if (!m[0].length) re.lastIndex++;
  }
  return out + escapeHtml(code.slice(last));
}

function inline(text) {
  const stash = [];
  const keep = (html) => { stash.push(html); return `\u0000${stash.length - 1}\u0000`; };
  let s = text.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${escapeHtml(code)}</code>`));
  s = escapeHtml(s);
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => keep(`<a href="${url}" target="_blank" rel="noreferrer">${label}</a>`));
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?])/g, (_, lead, url) => `${lead}${keep(`<a href="${url}" target="_blank" rel="noreferrer">${url}</a>`)}`);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^\w*])\*([^*\s][^*\n]*?)\*(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^\w_])_([^_\s][^_\n]*?)_(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[Number(i)]);
}

const isTableRow = (line) => /^\s*\|.*\|\s*$/.test(line);
const isTableRule = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

function blocks(text) {
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  let para = [];
  const flush = () => { if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; } };

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { flush(); i++; continue; }

    const heading = /^(#{1,4})\s+(.+?)\s*#*$/.exec(line);
    if (heading) { flush(); const level = heading[1].length; out.push(`<h${level}>${inline(heading[2])}</h${level}>`); i++; continue; }

    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) { flush(); out.push('<hr>'); i++; continue; }

    if (/^\s*>/.test(line)) {
      flush();
      const quote = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push(`<blockquote>${blocks(quote.join('\n'))}</blockquote>`);
      continue;
    }

    if (isTableRow(line) && i + 1 < lines.length && isTableRule(lines[i + 1])) {
      flush();
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && isTableRow(lines[i])) rows.push(cells(lines[i++]));
      out.push(`<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }

    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      flush();
      const ordered = /\d/.test(item[2]);
      const baseIndent = item[1].length;
      const items = [];
      while (i < lines.length) {
        const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        if (m && m[1].length === baseIndent) { items.push([m[3]]); i++; }
        else if (lines[i].trim() && /^\s+/.test(lines[i]) && /^\s*/.exec(lines[i])[0].length > baseIndent && items.length) { items[items.length - 1].push(lines[i].slice(baseIndent + 2)); i++; }
        else if (!lines[i].trim() && i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && /^\s*/.exec(lines[i + 1])[0].length > baseIndent) { i++; }
        else break;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((parts) => `<li>${parts.length > 1 ? `${inline(parts[0])}${blocks(parts.slice(1).join('\n'))}` : inline(parts[0])}</li>`).join('')}</${tag}>`);
      continue;
    }

    para.push(line);
    i++;
  }
  flush();
  return out.join('');
}

/** @returns {string} safe HTML */
export function renderMarkdown(source) {
  const text = String(source || '').replace(/\r\n/g, '\n');
  const fence = /(^|\n)[ \t]*```([\w+#.-]*)[^\n]*\n([\s\S]*?)(?:\n[ \t]*```(?=\n|$)|$)/g;
  let html = '';
  let last = 0;
  let m;
  while ((m = fence.exec(text))) {
    html += blocks(text.slice(last, m.index + m[1].length));
    const lang = m[2] || '';
    html += `<div class="code"><div class="code-head"><span>${escapeHtml(lang || 'code')}</span><button type="button" data-copy>Copy</button></div><pre><code>${highlight(m[3], lang)}</code></pre></div>`;
    last = m.index + m[0].length;
    if (!m[0].length) fence.lastIndex++;
  }
  return html + blocks(text.slice(last));
}
