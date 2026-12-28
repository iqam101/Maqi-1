'use strict';
// "Check for updates": looks at the newest GitHub release of the app's
// repository, downloads its Setup .exe and runs it. Publishing a new version
// is just: bump "version" in package.json, run `npm run dist`, and attach
// dist/Maqi-1-Setup-<version>.exe to a GitHub release tagged v<version>.
const path = require('path');
const { spawn } = require('child_process');
const paths = require('../paths');
const store = require('../store');

const UPDATE_JOB = 'update';

function parseVersion(v) {
  return String(v || '').replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map((n) => parseInt(n, 10) || 0);
}

function isNewer(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) > (b[i] || 0)) return true;
    if ((a[i] || 0) < (b[i] || 0)) return false;
  }
  return false;
}

function repoSlug() {
  const raw = String(store.get().updates.repo || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/+$/, '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(raw)) throw new Error('The update repository should look like "owner/name". Fix it in Settings > Updates.');
  return raw;
}

class Updater {
  /** @param {{downloads: object, currentVersion: string, portable: boolean, quit: ()=>void}} deps */
  constructor({ downloads, currentVersion, portable, quit }) {
    this.downloads = downloads;
    this.currentVersion = currentVersion;
    this.portable = portable;
    this.quit = quit;
    this.latest = null;
    this.installerPath = null;
  }

  async check() {
    const repo = repoSlug();
    const base = { current: this.currentVersion, repo, page: `https://github.com/${repo}/releases` };
    let res;
    try {
      res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { 'User-Agent': 'Maqi-1', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15000) });
    } catch {
      return { ...base, status: 'offline', message: 'Could not reach GitHub. Check your internet connection.' };
    }
    if (res.status === 404) return { ...base, status: 'none', message: 'No releases have been published yet.' };
    if (res.status === 403 || res.status === 429) return { ...base, status: 'offline', message: 'GitHub is limiting requests right now. Try again in a few minutes.' };
    if (!res.ok) return { ...base, status: 'offline', message: `GitHub answered HTTP ${res.status}.` };

    const release = await res.json();
    const version = String(release.tag_name || '').replace(/^v/i, '');
    const assets = release.assets || [];
    const installer = assets.find((a) => /setup.*\.exe$/i.test(a.name)) || assets.find((a) => /\.exe$/i.test(a.name) && !/portable/i.test(a.name));
    const info = {
      ...base,
      latest: version,
      notes: String(release.body || '').slice(0, 4000),
      page: release.html_url || base.page,
      asset: installer ? { name: installer.name, url: installer.browser_download_url, size: installer.size } : null,
      portable: this.portable,
    };
    if (!isNewer(version, this.currentVersion)) return { ...info, status: 'current', message: 'You are on the latest version.' };
    this.latest = info;
    if (!installer) return { ...info, status: 'manual', message: `Version ${version} is out, but it has no installer attached. Open the release page to get it.` };
    if (this.portable) return { ...info, status: 'manual', message: `Version ${version} is available. This is the portable copy, so download the new one from the release page.` };
    return { ...info, status: 'available', message: `Version ${version} is available.` };
  }

  /** Downloads the installer (progress arrives as download events with id "update"). */
  async download() {
    const info = this.latest;
    if (!info || !info.asset) throw new Error('Check for updates first.');
    const url = new URL(info.asset.url);
    if (url.hostname !== 'github.com') throw new Error('Refusing to download an update from outside github.com.');
    const dest = path.join(paths.tempDir, path.basename(info.asset.name));
    await this.downloads.start({ id: UPDATE_JOB, kind: 'update', name: `Maqi 1 ${info.latest}`, url: info.asset.url, dest });
    this.installerPath = dest;
    return { ready: true, version: info.latest };
  }

  /** Starts the downloaded installer and closes the app so files can be replaced. */
  install() {
    if (!this.installerPath) throw new Error('Download the update first.');
    const child = spawn(this.installerPath, [], { detached: true, stdio: 'ignore' });
    child.unref();
    setTimeout(() => this.quit(), 400);
    return { started: true };
  }
}

module.exports = { Updater, isNewer, UPDATE_JOB };
