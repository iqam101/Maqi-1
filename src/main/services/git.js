'use strict';
// Thin wrapper around the git command line (if git is installed).
const { execFile, spawn } = require('child_process');

/**
 * Environment for a git call. A GitHub token is handed to git through
 * environment-only config, scoped to github.com, so it never appears on a
 * command line and is never written into the repository's own config.
 */
function gitEnv(token) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (token) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  }
  return env;
}

function explain(message) {
  const text = String(message || '').trim();
  if (/could not read Username|Authentication failed|terminal prompts disabled|Invalid username or password|403/i.test(text)) {
    return 'GitHub refused access. Connect your GitHub account in Settings > GitHub (the token needs permission for this repository), then try again.';
  }
  if (/Repository not found|not found/i.test(text) && /github\.com/i.test(text)) return 'GitHub could not find that repository. Check the name, or connect your account if it is private.';
  if (/Could not resolve host|unable to access|Failed to connect/i.test(text)) return 'Could not reach the server. Check your internet connection.';
  return text;
}

function git(cwd, args, { token, timeout = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: gitEnv(token), timeout }, (err, stdout, stderr) => {
      if (err) {
        const failure = new Error(explain((stderr || stdout || err.message).toString()));
        failure.code = err.code;
        reject(failure);
      } else resolve(stdout.toString());
    });
  });
}

async function available() {
  try { await git(process.cwd(), ['--version']); return true; } catch { return false; }
}

const STATUS = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', '?': 'untracked', U: 'conflict', C: 'copied' };

async function info(cwd) {
  try { await git(cwd, ['--version']); } catch { return { available: false, isRepo: false, changes: [] }; }
  try { await git(cwd, ['rev-parse', '--is-inside-work-tree']); } catch { return { available: true, isRepo: false, changes: [] }; }
  let branch = '';
  try { branch = (await git(cwd, ['branch', '--show-current'])).trim(); } catch { /* detached or empty */ }
  let remote = '';
  let remoteUrl = '';
  try { remote = (await git(cwd, ['remote'])).trim().split('\n')[0] || ''; } catch { /* none */ }
  if (remote) {
    try { remoteUrl = (await git(cwd, ['remote', 'get-url', remote])).trim().replace(/\/\/[^@/]+@/, '//'); } catch { /* none */ }
  }
  // Commits not pushed yet / not pulled yet, compared with what was last fetched.
  let ahead = 0;
  let behind = 0;
  let upstream = false;
  try {
    const counts = (await git(cwd, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD'])).trim().split(/\s+/);
    behind = Number(counts[0]) || 0;
    ahead = Number(counts[1]) || 0;
    upstream = true;
  } catch { /* no upstream branch yet */ }
  const raw = await git(cwd, ['status', '--porcelain', '-uall']);
  const changes = raw.split('\n').filter(Boolean).slice(0, 300).map((line) => {
    const code = line.slice(0, 2);
    const file = line.slice(3).replace(/^"|"$/g, '').split(' -> ').pop();
    const key = code.trim()[0] || '?';
    return { path: file, status: STATUS[key] || 'modified' };
  });
  return { available: true, isRepo: true, branch, remote, remoteUrl, upstream, ahead, behind, changes };
}

async function init(cwd) {
  await git(cwd, ['init']);
  return info(cwd);
}

/**
 * Commits either the given files only, or everything that changed.
 * `identity` ({name, email}) is used only when git has no author configured.
 */
async function commit(cwd, message, files, identity) {
  const text = String(message || '').trim();
  if (!text) throw new Error('Write a commit message first.');
  const scope = files && files.length ? ['--', ...files] : [];
  const run = (who) => git(cwd, [...(who ? ['-c', `user.name=${who.name}`, '-c', `user.email=${who.email}`] : []), 'commit', '-m', text, ...scope]);
  try {
    await git(cwd, ['add', '-A', ...scope]);
    // "diff --cached --quiet" succeeds only when nothing is staged.
    const nothing = await git(cwd, ['diff', '--cached', '--quiet', ...scope]).then(() => true, () => false);
    if (nothing) throw new Error('There is nothing new to commit.');
    try {
      await run(null);
    } catch (err) {
      if (identity && /tell me who you are|user\.email|user\.name|empty ident/i.test(err.message)) await run(identity);
      else throw err;
    }
  } catch (err) {
    if (/tell me who you are|user\.email|user\.name|empty ident/i.test(err.message)) {
      throw new Error('Git does not know your name yet. Connect your GitHub account in Settings > GitHub, or run these once in a terminal:\ngit config --global user.name "Your Name"\ngit config --global user.email "you@example.com"');
    }
    if (/nothing to commit|no changes added/i.test(err.message)) throw new Error('There is nothing new to commit.');
    throw err;
  }
  return info(cwd);
}

async function push(cwd, token) {
  try {
    await git(cwd, ['push'], { token, timeout: 300000 });
  } catch (err) {
    if (!/no upstream branch|has no upstream|--set-upstream/i.test(err.message)) throw err;
    const remote = (await git(cwd, ['remote'])).trim().split('\n')[0];
    if (!remote) throw new Error('This repository has no remote to push to.');
    await git(cwd, ['push', '-u', remote, 'HEAD'], { token, timeout: 300000 });
  }
  return info(cwd);
}

async function pull(cwd, token) {
  try {
    await git(cwd, ['pull', '--ff-only'], { token, timeout: 300000 });
  } catch (err) {
    if (/Not possible to fast-forward|diverging|divergent/i.test(err.message)) throw new Error('Your copy and the remote have both changed, so they cannot be combined automatically. Merge or rebase in a terminal.');
    if (/would be overwritten|local changes/i.test(err.message)) throw new Error('Commit (or undo) your local changes before pulling.');
    throw err;
  }
  return info(cwd);
}

/** Clones a repository into `dest`, reporting progress as { phase, percent }. */
function clone(url, dest, { token, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['clone', '--progress', url, dest], { windowsHide: true, env: gitEnv(token) });
    let tail = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Cloning took longer than 15 minutes and was stopped.')); }, 15 * 60 * 1000);
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      tail = (tail + text).slice(-2000);
      const m = /(Counting objects|Compressing objects|Receiving objects|Resolving deltas|Updating files):\s+(\d+)%/g;
      let last = null;
      for (let hit = m.exec(text); hit; hit = m.exec(text)) last = hit;
      if (last && onProgress) onProgress({ phase: last[1], percent: Number(last[2]) });
    });
    child.on('error', (err) => { clearTimeout(timer); reject(new Error(err.code === 'ENOENT' ? 'Git is not installed on this PC. Install it from git-scm.com, then try again.' : err.message)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(dest);
      else reject(new Error(explain(tail.split(/\r?\n|\r/).filter((l) => /fatal|error|denied|not found/i.test(l)).join('\n') || tail)));
    });
  });
}

module.exports = { available, info, init, commit, push, pull, clone };
