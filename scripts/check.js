'use strict';
// Quick static check with no extra tools:  npm run check
//   1. every .js file parses
//   2. every import in the window code points at a file that exists and at a
//      name that file really exports (the app has no bundler to catch this)
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const problems = [];

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

const rel = (file) => path.relative(ROOT, file).replace(/\\/g, '/');
const mainFiles = [...walk(path.join(ROOT, 'src', 'main')), ...walk(path.join(ROOT, 'scripts'))];
const pageFiles = walk(path.join(ROOT, 'src', 'renderer'));

// ---- 1. syntax --------------------------------------------------------------------------
for (const file of mainFiles) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status !== 0) problems.push(`${rel(file)}: ${res.stderr.trim().split('\n').slice(0, 4).join(' | ')}`);
}
for (const file of pageFiles) {
  const res = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: fs.readFileSync(file), encoding: 'utf8' });
  if (res.status !== 0) problems.push(`${rel(file)}: ${res.stderr.trim().split('\n').slice(0, 4).join(' | ')}`);
}

// ---- 2. imports and exports in the window code ----------------------------------------------
const exportsOf = new Map();
for (const file of pageFiles) {
  const src = fs.readFileSync(file, 'utf8');
  const names = new Set();
  for (const m of src.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([\w$]+)/gm)) names.add(m[1]);
  for (const m of src.matchAll(/^export\s*\{([^}]+)\}/gm)) for (const part of m[1].split(',')) names.add(part.trim().split(/\s+as\s+/).pop());
  exportsOf.set(file, names);
}
for (const file of pageFiles) {
  const src = fs.readFileSync(file, 'utf8');
  for (const m of src.matchAll(/^import\s+(?:\{([^}]+)\}|\*\s+as\s+([\w$]+))\s+from\s+'([^']+)'/gm)) {
    const target = path.resolve(path.dirname(file), m[3]);
    const available = exportsOf.get(target);
    if (!available) { problems.push(`${rel(file)}: imports missing file ${m[3]}`); continue; }
    if (m[1]) {
      for (const part of m[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0];
        if (name && !available.has(name)) problems.push(`${rel(file)}: "${name}" is not exported by ${m[3]}`);
      }
    } else {
      for (const use of src.matchAll(new RegExp(`\\b${m[2]}\\.([\\w$]+)`, 'g'))) {
        if (!available.has(use[1])) problems.push(`${rel(file)}: "${m[2]}.${use[1]}" is not exported by ${m[3]}`);
      }
    }
  }
}

// ---- 3. main-process requires point at real files --------------------------------------------
for (const file of mainFiles) {
  const src = fs.readFileSync(file, 'utf8');
  for (const m of src.matchAll(/require\('(\.[^']+)'\)/g)) {
    const target = path.resolve(path.dirname(file), m[1]);
    if (!fs.existsSync(target) && !fs.existsSync(`${target}.js`) && !fs.existsSync(path.join(target, 'index.js'))) problems.push(`${rel(file)}: requires missing file ${m[1]}`);
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  console.error(`\n${problems.length} problem(s).`);
  process.exit(1);
}
console.log(`OK: ${mainFiles.length + pageFiles.length} files checked.`);
