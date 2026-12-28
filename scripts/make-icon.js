'use strict';
// Draws the app icon and writes:
//   build/icon.ico                 (installer + exe icon, sizes 16-256)
//   src/renderer/assets/icon.png   (window icon)
// Run with:  npm run icon
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, nativeImage } = require('electron');

const ROOT = path.join(__dirname, '..');
const SIZES = [16, 24, 32, 48, 64, 128, 256];

const SVG = `
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 256 256">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#13201a"/><stop offset="1" stop-color="#070b09"/>
    </linearGradient>
    <linearGradient id="m" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#6df5ab"/><stop offset="1" stop-color="#22c06a"/>
    </linearGradient>
  </defs>
  <rect x="8" y="8" width="240" height="240" rx="56" fill="url(#bg)" stroke="#2fd67a" stroke-opacity=".55" stroke-width="6"/>
  <g fill="#2fd67a" opacity=".22">
    <rect x="40" y="34" width="8" height="26" rx="4"/><rect x="104" y="30" width="8" height="18" rx="4"/>
    <rect x="144" y="30" width="8" height="30" rx="4"/><rect x="208" y="36" width="8" height="20" rx="4"/>
    <rect x="124" y="196" width="8" height="26" rx="4"/>
  </g>
  <path d="M66 186 V78 L128 146 L190 78 V186" fill="none" stroke="url(#m)" stroke-width="28" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

/** Packs PNG images into one .ico file (PNG-encoded entries, supported since Windows Vista). */
function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = 6 + images.length * 16;
  for (const { size, png } of images) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    entries.push(entry);
  }
  return Buffer.concat([header, ...entries, ...images.map((i) => i.png)]);
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 512, height: 512, show: false, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true } });
  const html = `<html><body style="margin:0;background:transparent;overflow:hidden">${SVG}</body></html>`;
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const shot = await win.webContents.capturePage();
  const master = nativeImage.createFromBuffer(shot.toPNG());

  const images = SIZES.map((size) => ({ size, png: master.resize({ width: size, height: size, quality: 'best' }).toPNG() }));
  fs.mkdirSync(path.join(ROOT, 'build'), { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'src', 'renderer', 'assets'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'build', 'icon.ico'), buildIco(images));
  fs.writeFileSync(path.join(ROOT, 'build', 'icon.png'), master.resize({ width: 512, height: 512, quality: 'best' }).toPNG());
  fs.writeFileSync(path.join(ROOT, 'src', 'renderer', 'assets', 'icon.png'), images[images.length - 1].png);
  console.log(`Wrote build/icon.ico (${SIZES.join(', ')} px), build/icon.png and src/renderer/assets/icon.png`);
  app.exit(0);
}).catch((err) => { console.error(err); app.exit(1); });
