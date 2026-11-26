/* An intraday chart drawn from real trades. No chart library.
 *
 * Points are (time, price) pairs taken straight from the pool's trade tape, so
 * the line and the tape below it are the same data. Nothing is interpolated
 * across a gap and nothing is sampled from a series we do not have.
 */

const W = 720;
const H = 260;
const PAD = { top: 16, right: 58, bottom: 26, left: 10 };

export const RANGES = [
  ["1h", 60 * 60e3],
  ["6h", 6 * 60 * 60e3],
  ["24h", 24 * 60 * 60e3],
  ["all", Infinity],
];

function scale(points, rangeMs) {
  const from = rangeMs === Infinity ? -Infinity : Date.now() - rangeMs;
  const kept = points.filter((p) => p.at.getTime() >= from);
  return kept;
}

function fmtPrice(v) {
  if (v === 0) return "0";
  if (v < 0.0001) return v.toExponential(2);
  if (v < 1) return v.toFixed(6);
  return v.toFixed(4);
}

export function drawChart(host, points, rangeMs = 6 * 60 * 60e3) {
  host.innerHTML = "";
  if (!points || points.length < 2) {
    host.innerHTML = '<p class="dim" style="font-size:13px;padding:28px 0;text-align:center">Not enough trades in the last few hours to draw a line. The tape below is the whole record.</p>';
    return null;
  }

  const pts = scale(points, rangeMs);
  if (pts.length < 2) {
    host.innerHTML = '<p class="dim" style="padding:28px;text-align:center">Not enough trades in this range. Choose a wider range.</p>';
    return null;
  }
  const xs = pts.map((p) => p.at.getTime());
  const ys = pts.map((p) => p.price);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  let y0 = Math.min(...ys), y1 = Math.max(...ys);
  if (y0 === y1) { y0 *= 0.99; y1 *= 1.01; }
  const padY = (y1 - y0) * 0.12;
  y0 -= padY; y1 += padY;

  const px = (t) => PAD.left + ((t - x0) / Math.max(1, x1 - x0)) * (W - PAD.left - PAD.right);
  const py = (v) => PAD.top + (1 - (v - y0) / (y1 - y0)) * (H - PAD.top - PAD.bottom);

  const line = pts.map((p, i) => `${i ? "L" : "M"}${px(p.at.getTime()).toFixed(1)} ${py(p.price).toFixed(1)}`).join(" ");
  const area = `${line} L${px(x1).toFixed(1)} ${H - PAD.bottom} L${px(x0).toFixed(1)} ${H - PAD.bottom} Z`;
  const up = pts[pts.length - 1].price >= pts[0].price;
  const stroke = up ? "var(--good)" : "var(--bad)";

  const uid = "g" + Math.random().toString(36).slice(2, 8);
  const gridY = [0, 0.5, 1]
    .map((f) => {
      const y = PAD.top + f * (H - PAD.top - PAD.bottom);
      const v = y1 - f * (y1 - y0);
      return `<line x1="${PAD.left}" y1="${y.toFixed(1)}" x2="${W - PAD.right}" y2="${y.toFixed(1)}" class="ch-grid"/>` +
             `<text x="${W - PAD.right + 8}" y="${(y + 4).toFixed(1)}" class="ch-label">${fmtPrice(v)}</text>`;
    })
    .join("");

  const t0 = new Date(x0), t1 = new Date(x1);
  const fmtT = (d) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const fmtD = (d) => d.toLocaleDateString([], { month: "short", day: "numeric" });
  const span = x1 - x0;
  const leftLabel = span > 36 * 3600e3 ? fmtD(t0) + " " + fmtT(t0) : fmtT(t0);
  const rightLabel = span > 36 * 3600e3 ? fmtD(t1) + " " + fmtT(t1) : fmtT(t1);

  host.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="ch" role="img"
         aria-label="Price of the last ${pts.length} trades, from ${fmtPrice(pts[0].price)} to ${fmtPrice(pts[pts.length - 1].price)}">
      <defs>
        <linearGradient id="${uid}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${stroke}" stop-opacity=".28"/>
          <stop offset="100%" stop-color="${stroke}" stop-opacity="0"/>
        </linearGradient>
      </defs>
      ${gridY}
      <path d="${area}" fill="url(#${uid})"/>
      <path d="${line}" fill="none" stroke="${stroke}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
      <circle id="${uid}-dot" r="3.5" fill="${stroke}" opacity="0"/>
      <line id="${uid}-rule" y1="${PAD.top}" y2="${H - PAD.bottom}" class="ch-rule" opacity="0" vector-effect="non-scaling-stroke"/>
      <text x="${PAD.left}" y="${H - 6}" class="ch-label">${leftLabel}</text>
      <text x="${W - PAD.right}" y="${H - 6}" class="ch-label" text-anchor="end">${rightLabel}</text>
    </svg>
    <p class="ch-read" data-crosshair>${pts.length} trades · ${fmtPrice(pts[0].price)} → ${fmtPrice(pts[pts.length - 1].price)}</p>
  `;

  // Crosshair. Pointer math only; the points stay in the closure.
  const svg = host.querySelector("svg");
  const dot = host.querySelector(`#${uid}-dot`);
  const rule = host.querySelector(`#${uid}-rule`);
  const read = host.querySelector("[data-crosshair]");

  svg.addEventListener("pointermove", (ev) => {
    const box = svg.getBoundingClientRect();
    const vx = ((ev.clientX - box.left) / box.width) * W;
    let best = pts[0], bestD = Infinity;
    for (const p of pts) {
      const d = Math.abs(px(p.at.getTime()) - vx);
      if (d < bestD) { bestD = d; best = p; }
    }
    const x = px(best.at.getTime()), y = py(best.price);
    dot.setAttribute("cx", x); dot.setAttribute("cy", y); dot.setAttribute("opacity", "1");
    rule.setAttribute("x1", x); rule.setAttribute("x2", x); rule.setAttribute("opacity", "1");
    read.textContent =
      `${fmtPrice(best.price)} · ${best.side} ${best.usd < 1000 ? best.usd.toFixed(0) + " USD" : (best.usd / 1000).toFixed(1) + "K USD"} · ` +
      best.at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  });
  svg.addEventListener("pointerleave", () => {
    dot.setAttribute("opacity", "0");
    rule.setAttribute("opacity", "0");
    read.textContent = `${pts.length} trades · ${fmtPrice(pts[0].price)} → ${fmtPrice(pts[pts.length - 1].price)}`;
  });

  return { from: pts[0].at, to: pts[pts.length - 1].at, count: pts.length, first: pts[0].price, last: pts[pts.length - 1].price };
}

export { fmtPrice };
