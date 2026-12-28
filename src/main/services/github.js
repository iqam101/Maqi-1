'use strict';
// GitHub account connection: checks a personal access token, lists the
// account's repositories and understands the ways people write a repo address.
const API = 'https://api.github.com';

async function api(token, pathname) {
  if (!token) throw new Error('Connect your GitHub account first (Settings > GitHub).');
  let res;
  try {
    res = await fetch(`${API}${pathname}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'Maqi-1', 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new Error('Could not reach GitHub. Check your internet connection.');
  }
  if (res.status === 401) throw new Error('GitHub did not accept that token. It may be mistyped, expired or revoked.');
  if (res.status === 403 || res.status === 429) throw new Error('GitHub refused the request. The token may be missing a permission, or GitHub is limiting requests right now.');
  if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}.`);
  return res.json();
}

/** Who the token belongs to. */
async function user(token) {
  const u = await api(token, '/user');
  return { login: u.login, id: u.id, name: u.name || u.login };
}

/** The account's repositories, most recently changed first (up to 200). */
async function repos(token) {
  const out = [];
  for (let page = 1; page <= 2; page++) {
    const list = await api(token, `/user/repos?per_page=100&sort=pushed&page=${page}`);
    for (const r of list) {
      out.push({ fullName: r.full_name, name: r.name, private: Boolean(r.private), description: r.description || '', url: r.clone_url, pushedAt: r.pushed_at, fork: Boolean(r.fork) });
    }
    if (list.length < 100) break;
  }
  return out;
}

/**
 * Accepts "owner/name", https://github.com/owner/name(.git), git@github.com:owner/name.git
 * or any other https git address. Returns { name, url, github }.
 */
function parseRepo(input) {
  const text = String(input || '').trim().replace(/\/+$/, '');
  if (!text) throw new Error('Enter a repository, for example owner/name or a GitHub link.');
  let m = /^([\w.-]+)\/([\w.-]+)$/.exec(text);
  if (m) return { name: m[2].replace(/\.git$/i, ''), url: `https://github.com/${m[1]}/${m[2].replace(/\.git$/i, '')}.git`, github: true };
  m = /^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?$/i.exec(text);
  if (m) return { name: m[2], url: `https://github.com/${m[1]}/${m[2]}.git`, github: true };
  let url;
  try { url = new URL(text); } catch { throw new Error('That does not look like a repository address. Use owner/name or a full https link.'); }
  if (url.protocol !== 'https:') throw new Error('Only https repository links are supported.');
  if (url.username || url.password) throw new Error('Remove the user name or password from the link. Connect your account in Settings instead.');
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.hostname.toLowerCase() === 'github.com') {
    if (parts.length < 2) throw new Error('That GitHub link does not point at a repository.');
    const name = parts[1].replace(/\.git$/i, '');
    return { name, url: `https://github.com/${parts[0]}/${name}.git`, github: true };
  }
  if (!parts.length) throw new Error('That link does not point at a repository.');
  return { name: parts[parts.length - 1].replace(/\.git$/i, ''), url: url.toString(), github: false };
}

module.exports = { user, repos, parseRepo };
