'use strict';
// Checks every catalog download link and prints its real size.
// Usage: npm run verify-catalog
const { CATALOG } = require('../src/main/services/catalog');

async function check(entry) {
  try {
    // Hugging Face answers the file itself with a redirect to its CDN; the
    // size of the real file is in x-linked-size on that first response.
    const res = await fetch(entry.url, { method: 'HEAD', redirect: 'manual', headers: { 'User-Agent': 'catalog-check' } });
    const size = Number(res.headers.get('x-linked-size') || res.headers.get('content-length') || 0);
    const ok = res.status >= 200 && res.status < 400;
    return { id: entry.id, ok, status: res.status, sizeGB: size ? size / 1024 ** 3 : 0, listed: entry.sizeGB };
  } catch (err) {
    return { id: entry.id, ok: false, status: err.message, sizeGB: 0, listed: entry.sizeGB };
  }
}

(async () => {
  const results = await Promise.all(CATALOG.map(check));
  let bad = 0;
  for (const r of results) {
    if (!r.ok) bad++;
    const drift = r.ok && Math.abs(r.sizeGB - r.listed) > 0.15 ? '  <-- size differs from catalog' : '';
    console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.id.padEnd(22)} HTTP ${String(r.status).padEnd(5)} ${r.sizeGB.toFixed(2)} GB (listed ${r.listed})${drift}`);
  }
  console.log(bad ? `\n${bad} link(s) failed.` : '\nAll catalog links are reachable.');
  process.exit(bad ? 1 : 0);
})();
