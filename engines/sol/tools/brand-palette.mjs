// One-off palette pass: Monero brand only (orange #ff6600, greys, white, black).
// Oranges become Monero orange. Tans, browns, peach and blues become neutral greys
// at the same lightness. Up/down greens and reds are kept for price direction.
// Usage: node tools/brand-palette.mjs css/launchpad.css css/app.css
import { readFile, writeFile } from 'node:fs/promises';

const ORANGE = 'ff6600';

function hsl(hex) {
  const n = hex.length <= 4 ? hex.slice(0, 3).split('').map((c) => c + c).join('') : hex.slice(0, 6);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  let h = 0, s = 0;
  if (d) {
    s = d / (1 - Math.abs(2 * l - 1));
    h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
  }
  return { h, s, l };
}
const grey = (l) => Math.round(l * 255).toString(16).padStart(2, '0').repeat(3);

function remap(match, hex) {
  const alpha = hex.length === 4 ? hex[3] + hex[3] : hex.length === 8 ? hex.slice(6) : '';
  const { h, s, l } = hsl(hex);
  if (s < 0.08) return match; // already neutral
  const green = h >= 90 && h <= 170;
  const red = (h >= 340 || h < 12) && s > 0.4;
  if (green || red) return match; // price direction colours
  const orange = h >= 12 && h < 45 && s > 0.6 && l > 0.45 && l < 0.82;
  if (orange) return '#' + ORANGE + alpha;
  return '#' + grey(l) + alpha;
}

for (const file of process.argv.slice(2)) {
  const src = await readFile(file, 'utf8');
  let changed = 0;
  const out = src.replace(/#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b/g, (m, hex) => {
    const r = remap(m, hex.toLowerCase());
    if (r.toLowerCase() !== m.toLowerCase()) changed++;
    return r;
  });
  await writeFile(file, out);
  console.log(file, changed, 'colours remapped');
}
