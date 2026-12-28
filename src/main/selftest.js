'use strict';
// Developer self-test:  electron . --selftest=<folder>
// Opens the app, walks through its screens, saves a screenshot of each one and
// a report.json listing anything the window logged as an error, then quits.
// A custom walk can be supplied as <folder>/steps.json:
//   [{ "name": "01-chat", "js": "optional script run in the page", "wait": 500 }]
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const click = (nav) => `document.querySelector('[data-nav="${nav}"]').click()`;
const DEFAULT_STEPS = [
  { name: '01-chat' },
  { name: '02-files', js: click('files') },
  { name: '03-models-local', js: click('models'), wait: 2600 },
  { name: '04-models-online', js: `[...document.querySelectorAll('.tabs button')].find((b) => b.dataset.tab === 'online').click()` },
  { name: '05-settings', js: click('settings') },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function run(win, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const wc = win.webContents;
  const logs = [];
  const errors = [];
  const finish = (code) => {
    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({ ok: errors.length === 0, errors, logs }, null, 2));
    app.exit(code);
  };
  const limit = Number(process.env.MAQI_SELFTEST_TIMEOUT) || 90000;
  const guard = setTimeout(() => { errors.push(`Timed out after ${Math.round(limit / 1000)} seconds.`); finish(2); }, limit);

  wc.on('console-message', (event, ...rest) => {
    // Newer Electron passes one event object; older versions pass (level, message).
    const level = typeof rest[0] === 'number' ? ['debug', 'info', 'warning', 'error'][rest[0]] : event.level;
    const message = typeof rest[1] === 'string' ? rest[1] : event.message;
    logs.push({ level, message });
    if (level === 'error') errors.push(`console: ${message}`);
  });
  wc.on('render-process-gone', (_e, details) => errors.push(`renderer crashed: ${details.reason}`));
  wc.on('did-fail-load', (_e, code, desc, url) => errors.push(`failed to load ${url}: ${desc}`));
  wc.on('preload-error', (_e, file, error) => errors.push(`preload error: ${error.message}`));

  try {
    if (wc.isLoading()) await new Promise((resolve) => wc.once('did-stop-loading', resolve));
    win.showInactive(); // a hidden window does not paint, so screenshots would be blank
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      ready = await wc.executeJavaScript(`document.documentElement.dataset.ready === '1'`).catch(() => false);
      if (!ready) await sleep(150);
    }
    if (!ready) errors.push('The window never finished starting.');

    const custom = path.join(outDir, 'steps.json');
    const steps = fs.existsSync(custom) ? JSON.parse(fs.readFileSync(custom, 'utf8')) : DEFAULT_STEPS;
    for (const step of steps) {
      if (step.js) {
        try {
          const result = await wc.executeJavaScript(`(async () => { ${step.js} })()`, true);
          if (result !== undefined) logs.push({ level: 'result', step: step.name, message: JSON.stringify(result) });
        } catch (err) {
          errors.push(`step ${step.name}: ${err.message}`);
        }
      }
      await sleep(step.wait || 700);
      if (step.shot === false) continue;
      const image = await wc.capturePage();
      fs.writeFileSync(path.join(outDir, `${step.name}.png`), image.toPNG());
    }
  } catch (err) {
    errors.push(`selftest: ${err.stack || err.message}`);
  }
  clearTimeout(guard);
  finish(errors.length ? 1 : 0);
}

module.exports = { run };
