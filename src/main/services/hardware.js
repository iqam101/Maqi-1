'use strict';
// What this PC can realistically run. Used to pick defaults (threads, context
// size) and to mark catalog models as "fits" / "too big".
const os = require('os');

function info() {
  const cpus = os.cpus() || [];
  const totalGB = os.totalmem() / 1024 ** 3;
  const freeGB = os.freemem() / 1024 ** 3;
  const logical = cpus.length || 2;
  // Hyper-threads do not help llama.cpp; physical cores do.
  const threads = Math.max(2, Math.min(8, Math.floor(logical / 2) || 2));
  // 8 GB machines report ~7.8, so round before comparing with model needs.
  const ramClass = Math.round(totalGB);
  return {
    cpu: cpus[0] ? cpus[0].model.trim() : 'Unknown CPU',
    logicalCores: logical,
    arch: process.arch,
    totalGB: Number(totalGB.toFixed(1)),
    freeGB: Number(freeGB.toFixed(1)),
    ramClass,
    recommendedThreads: threads,
    recommendedContext: ramClass < 10 ? 4096 : 8192,
    tier: ramClass < 6 ? 'tiny' : ramClass < 10 ? 'small' : ramClass < 20 ? 'medium' : 'large',
  };
}

module.exports = { info };
