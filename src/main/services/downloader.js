'use strict';
// Resumable downloads with progress. Data goes to "<dest>.part" and is renamed
// when complete, so a half-finished file is never mistaken for a real one.
// Pausing keeps the .part file; starting the same download again resumes it.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { EventEmitter } = require('events');

class DownloadManager extends EventEmitter {
  constructor() {
    super();
    this.jobs = new Map();
  }

  list() {
    return [...this.jobs.values()].map((j) => this.view(j));
  }

  view(job) {
    const { id, kind, name, url, dest, received, total, speed, state, error, meta } = job;
    const eta = speed > 0 && total > received ? Math.round((total - received) / speed) : null;
    return { id, kind, name, url, dest, received, total, speed, eta, state, error, meta, percent: total ? Math.min(100, (received / total) * 100) : null };
  }

  /**
   * @param {{id:string, url:string, dest:string, kind?:string, name?:string, headers?:object, meta?:object, validate?:(file:string)=>Promise<void>}} spec
   * @returns {Promise<object>} resolves when the file is complete; rejects on error/cancel/pause
   */
  start(spec) {
    const existing = this.jobs.get(spec.id);
    if (existing && existing.state === 'downloading') return existing.promise;
    const job = {
      ...spec,
      name: spec.name || path.basename(spec.dest),
      received: 0,
      total: 0,
      speed: 0,
      state: 'downloading',
      error: null,
      controller: new AbortController(),
      stopReason: null,
    };
    this.jobs.set(job.id, job);
    job.promise = this.run(job);
    // Callers that only watch events must not trigger unhandled rejections.
    job.promise.catch(() => {});
    return job.promise;
  }

  pause(id) { this.stop(id, 'paused'); }
  cancel(id) { this.stop(id, 'canceled'); }

  stop(id, reason) {
    const job = this.jobs.get(id);
    if (!job) return;
    if (job.state === 'downloading') {
      job.stopReason = reason;
      job.controller.abort();
    } else if (reason === 'canceled') {
      fsp.rm(job.dest + '.part', { force: true }).catch(() => {});
      job.state = 'canceled';
      this.emitProgress(job, true);
      this.jobs.delete(id);
    }
  }

  emitProgress(job, force = false) {
    const now = Date.now();
    if (!force && now - (job.lastEmit || 0) < 250) return;
    job.lastEmit = now;
    this.emit('progress', this.view(job));
  }

  async run(job) {
    const part = job.dest + '.part';
    try {
      await fsp.mkdir(path.dirname(job.dest), { recursive: true });
      let offset = 0;
      try { offset = (await fsp.stat(part)).size; } catch { /* fresh download */ }

      const headers = { 'User-Agent': 'Maqi-1', ...(job.headers || {}) };
      if (offset > 0) headers.Range = `bytes=${offset}-`;
      let res = await fetch(job.url, { headers, signal: job.controller.signal, redirect: 'follow' });
      if (res.status === 416) {
        // The .part file is already complete or stale: start over cleanly.
        await fsp.rm(part, { force: true });
        offset = 0;
        delete headers.Range;
        res = await fetch(job.url, { headers, signal: job.controller.signal, redirect: 'follow' });
      }
      if (!res.ok) {
        const hint = res.status === 401 || res.status === 403
          ? ' (this file needs an access token or a licence accepted on its web page)'
          : res.status === 404 ? ' (file not found at that link)' : '';
        throw new Error(`Download failed: HTTP ${res.status}${hint}`);
      }
      const resumed = res.status === 206 && offset > 0;
      if (!resumed) offset = 0;
      const length = Number(res.headers.get('content-length')) || 0;
      job.total = length ? length + offset : 0;
      job.received = offset;

      const out = fs.createWriteStream(part, { flags: resumed ? 'a' : 'w' });
      let windowStart = Date.now();
      let windowBytes = 0;
      try {
        for await (const chunk of res.body) {
          if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
          job.received += chunk.length;
          windowBytes += chunk.length;
          const elapsed = Date.now() - windowStart;
          if (elapsed >= 1000) {
            const instant = (windowBytes / elapsed) * 1000;
            job.speed = job.speed ? job.speed * 0.6 + instant * 0.4 : instant;
            windowStart = Date.now();
            windowBytes = 0;
          }
          this.emitProgress(job);
        }
      } finally {
        await new Promise((resolve) => out.end(resolve));
      }

      if (job.total && job.received < job.total) throw new Error('Connection closed before the download finished. Press download again to resume.');
      await fsp.rm(job.dest, { force: true });
      await fsp.rename(part, job.dest);
      if (job.validate) {
        try { await job.validate(job.dest); } catch (err) { await fsp.rm(job.dest, { force: true }); throw err; }
      }
      job.state = 'done';
      job.speed = 0;
      this.emitProgress(job, true);
      this.jobs.delete(job.id);
      return this.view(job);
    } catch (err) {
      if (job.stopReason === 'canceled') {
        await fsp.rm(part, { force: true }).catch(() => {});
        job.state = 'canceled';
        this.jobs.delete(job.id);
      } else if (job.stopReason === 'paused') {
        job.state = 'paused';
      } else {
        job.state = 'error';
        job.error = err && err.message ? err.message : String(err);
        if (/fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT|network/i.test(job.error)) job.error = 'Network problem. Check your connection, then press download again to resume.';
      }
      job.speed = 0;
      this.emitProgress(job, true);
      const failure = new Error(job.error || job.state);
      failure.state = job.state;
      throw failure;
    }
  }
}

module.exports = { DownloadManager };
