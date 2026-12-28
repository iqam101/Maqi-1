// The Matrix "digital rain" behind the welcome screen. Deliberately cheap:
// ~14 frames a second, one small canvas, and it stops completely when the
// welcome screen is gone, the window is hidden, or the setting is off.

const GLYPHS = 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉ0123456789<>/{}[]=+*';

export function startRain(canvas) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return () => {};
  const ctx = canvas.getContext('2d');
  const cell = 16;
  let columns = [];
  let width = 0;
  let height = 0;
  let timer = null;
  let stopped = false;

  const colors = () => {
    const css = getComputedStyle(document.documentElement);
    return { accent: css.getPropertyValue('--accent').trim() || '#2fd67a', bg: css.getPropertyValue('--bg').trim() || '#0a0f0c' };
  };

  function resize() {
    const rect = canvas.getBoundingClientRect();
    width = canvas.width = Math.max(1, Math.floor(rect.width));
    height = canvas.height = Math.max(1, Math.floor(rect.height));
    columns = Array.from({ length: Math.ceil(width / cell) }, () => Math.floor(Math.random() * -40));
    ctx.fillStyle = colors().bg;
    ctx.fillRect(0, 0, width, height);
  }

  function frame() {
    if (stopped || document.hidden || !canvas.isConnected) return;
    const { accent, bg } = colors();
    ctx.globalAlpha = 0.16;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);
    ctx.globalAlpha = 1;
    ctx.fillStyle = accent;
    ctx.font = `${cell - 3}px Consolas, monospace`;
    for (let i = 0; i < columns.length; i++) {
      const y = columns[i] * cell;
      if (y > 0) ctx.fillText(GLYPHS[Math.floor(Math.random() * GLYPHS.length)], i * cell, y);
      columns[i] = y > height && Math.random() > 0.96 ? Math.floor(Math.random() * -20) : columns[i] + 1;
    }
  }

  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();
  timer = setInterval(frame, 70);

  return () => {
    stopped = true;
    clearInterval(timer);
    observer.disconnect();
  };
}
