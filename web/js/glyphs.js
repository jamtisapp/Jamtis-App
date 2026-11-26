// jamtis glyph family, drawn on a 24 grid. Each glyph has a solid "fill" variant (app icons,
// selected tabs) and a matching outline variant (tab bar, buttons). Fills any element with
// data-g="name" (and optional data-gv="f" | "o" | "fo" for both, toggled by CSS).
const S = 'fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"';
export const GLYPHS = {
  markets: {
    f: '<rect x="3.5" y="7.5" width="5" height="9" rx="1.2"/><rect x="5.25" y="4.5" width="1.5" height="15" rx=".75"/><rect x="9.5" y="11" width="5" height="6.5" rx="1.2"/><rect x="11.25" y="8.5" width="1.5" height="12" rx=".75"/><rect x="15.5" y="5" width="5" height="8.5" rx="1.2"/><rect x="17.25" y="3" width="1.5" height="13.5" rx=".75"/>',
    o: '<rect x="4" y="8" width="4" height="8" rx="1"/><path d="M6 4.5V8M6 16v3.5"/><rect x="10" y="11.5" width="4" height="5.5" rx="1"/><path d="M12 8.5v3M12 17v3"/><rect x="16" y="5.5" width="4" height="7.5" rx="1"/><path d="M18 3v2.5M18 13v3.5"/>',
  },
  launch: {
    f: '<path fill-rule="evenodd" d="M12 2c3.3 2.1 5 5.6 5 9.6V15l-2 2.2H9L7 15v-3.4C7 7.6 8.7 4.1 12 2zm0 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/><path d="M6.6 12.4 3.8 14.8v4.4l3.6-1.9zM17.4 12.4l2.8 2.4v4.4l-3.6-1.9zM10 18.6h4c0 1.7-.8 2.8-2 3.6-1.2-.8-2-1.9-2-3.6z"/>',
    o: '<path d="M12 2.8c3 2 4.5 5.2 4.5 8.8v3.2l-1.8 2H9.3l-1.8-2v-3.2c0-3.6 1.5-6.8 4.5-8.8z"/><circle cx="12" cy="10" r="1.8"/><path d="M7.5 12.8 5 15v3.5l2.8-1.4M16.5 12.8 19 15v3.5l-2.8-1.4M10.4 19.5c.3 1 .9 1.7 1.6 2.2.7-.5 1.3-1.2 1.6-2.2"/>',
  },
  swap: {
    f: `<path ${S} stroke-width="2.5" d="M4.5 8h14M15 4.5 18.5 8 15 11.5M19.5 16h-14M9 12.5 5.5 16 9 19.5"/>`,
    o: '<path d="M4.5 8h14M15 4.5 18.5 8 15 11.5M19.5 16h-14M9 12.5 5.5 16 9 19.5"/>',
  },
  portfolio: {
    f: '<path fill-rule="evenodd" d="M5.5 4h11A1.5 1.5 0 0 1 18 5.5V7H5.5a.75.75 0 0 0 0 1.5H19a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5.5A2.5 2.5 0 0 1 3 17.5v-11A2.5 2.5 0 0 1 5.5 4zm11 8.75a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z"/>',
    o: '<path d="M18 7V5.8A1.8 1.8 0 0 0 16.2 4H6a2.5 2.5 0 0 0-2.5 2.5v11A2.5 2.5 0 0 0 6 20h12.5a2 2 0 0 0 2-2v-9a2 2 0 0 0-2-2H6a2.5 2.5 0 0 1-2.5-2.5"/><circle cx="16.5" cy="13.5" r="1.2"/>',
  },
  proof: {
    f: '<path fill-rule="evenodd" d="M12 2.2 19.8 5.3v5.9c0 5-3.3 9.2-7.8 10.7-4.5-1.5-7.8-5.7-7.8-10.7V5.3zM9.18 11.32l1.72 1.72 4.12-4.12a1.1 1.1 0 0 1 1.56 1.56l-5.68 5.68-3.28-3.28a1.1 1.1 0 0 1 1.56-1.56z"/>',
    o: '<path d="M12 3 19 5.8v5.4c0 4.5-3 8.3-7 9.8-4-1.5-7-5.3-7-9.8V5.8z"/><path d="M8.8 12.2l2.2 2.2 4.4-4.5"/>',
  },
  docs: {
    f: '<path d="M2.8 5.6c2.9-1.3 5.8-1.2 8.45.5v14.1c-2.65-1.6-5.55-1.7-8.45-.4zM21.2 5.6c-2.9-1.3-5.8-1.2-8.45.5v14.1c2.65-1.6 5.55-1.7 8.45-.4z"/>',
    o: '<path d="M3.5 6c2.8-1.2 5.6-1.1 8.5.6v13.2c-2.9-1.6-5.7-1.7-8.5-.5zM20.5 6c-2.8-1.2-5.6-1.1-8.5.6v13.2c2.9-1.6 5.7-1.7 8.5-.5z"/>',
  },
  star: {
    f: '<path stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" d="M12 2.8l2.85 5.78 6.38.93-4.62 4.5 1.09 6.35L12 17.36 6.3 20.36l1.09-6.35-4.62-4.5 6.38-.93z"/>',
    o: '<path d="M12 3.2l2.7 5.5 6 .9-4.35 4.25 1.03 6L12 17.02 6.62 19.85l1.03-6L3.3 9.6l6-.9z"/>',
  },
  privacy: {
    f: '<path fill-rule="evenodd" d="M12 5c-5 0-8.6 3.9-9.8 7 1.2 3.1 4.8 7 9.8 7s8.6-3.9 9.8-7C20.6 8.9 17 5 12 5zm0 3.6a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8z"/><path d="M4.2 3.6 20.4 19.8" stroke="var(--gap, #000)" stroke-width="4.6" stroke-linecap="round"/><path d="M4.2 3.6 20.4 19.8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    o: '<path d="M3 12s3.4-6 9-6 9 6 9 6-3.4 6-9 6-9-6-9-6z"/><circle cx="12" cy="12" r="2.6"/><path d="M4.5 4.5l15 15"/>',
  },
  eye: {
    f: '<path fill-rule="evenodd" d="M12 5c-5 0-8.6 3.9-9.8 7 1.2 3.1 4.8 7 9.8 7s8.6-3.9 9.8-7C20.6 8.9 17 5 12 5zm0 3.6a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8z"/>',
    o: '<path d="M3 12s3.4-6 9-6 9 6 9 6-3.4 6-9 6-9-6-9-6z"/><circle cx="12" cy="12" r="2.6"/>',
  },
  install: {
    f: '<path d="M12 2.8a1.4 1.4 0 0 1 1.4 1.4v7.9l2.5-2.5a1.4 1.4 0 1 1 2 2l-4.9 4.9a1.4 1.4 0 0 1-2 0L6.1 11.6a1.4 1.4 0 1 1 2-2l2.5 2.5V4.2A1.4 1.4 0 0 1 12 2.8zM3.6 15.6a1.4 1.4 0 0 1 2.8 0v2.6h11.2v-2.6a1.4 1.4 0 0 1 2.8 0v3.2A2.4 2.4 0 0 1 18 21.2H6a2.4 2.4 0 0 1-2.4-2.4z"/>',
    o: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M4.5 16v2.5A2 2 0 0 0 6.5 20.5h11a2 2 0 0 0 2-2V16"/>',
  },
  grid: {
    f: '<rect x="3.5" y="3.5" width="7.5" height="7.5" rx="2"/><rect x="13" y="3.5" width="7.5" height="7.5" rx="2"/><rect x="3.5" y="13" width="7.5" height="7.5" rx="2"/><rect x="13" y="13" width="7.5" height="7.5" rx="2"/>',
    o: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6"/>',
  },
  theme: {
    f: '<path fill-rule="evenodd" d="M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19zm0 2.2v14.6a7.3 7.3 0 0 0 0-14.6z"/>',
    o: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17"/><path d="M12 3.5a8.5 8.5 0 0 0 0 17z" fill="currentColor" stroke="none"/>',
  },
  globe: {
    f: `<g ${S} stroke-width="2.1"><circle cx="12" cy="12" r="8.6"/><path d="M3.6 12h16.8M12 3.4c2.4 2.4 3.6 5.3 3.6 8.6s-1.2 6.2-3.6 8.6c-2.4-2.4-3.6-5.3-3.6-8.6s1.2-6.2 3.6-8.6z"/></g>`,
    o: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.3 2.3 3.5 5.1 3.5 8.5s-1.2 6.2-3.5 8.5c-2.3-2.3-3.5-5.1-3.5-8.5s1.2-6.2 3.5-8.5z"/>',
  },
  search: { o: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.4-4.4"/>' },
  check: { o: '<path d="m5 12.5 4.5 4.5L19 7.5"/>' },
  x: { o: '<path d="M6 6l12 12M18 6 6 18"/>' },
  expand: { o: '<path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7"/>' },
  ext: { o: '<path d="M8 16 16 8M9.5 8H16v6.5"/>' },
  chev: { o: '<path d="m9 6 6 6-6 6"/>' },
  refresh: { o: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4.2h-4.2"/>' },
  image: { o: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.8"/><path d="m20.5 16-4.8-4.8L6 19.5"/>' },
};

// Apps-sheet tile glyphs: precise line drawings in ink with ONE detail in the active chain colour
// (.ac stroke, .acf fill, .acs stroke + tinted fill). Same 24 grid as the family above.
export const TILES = {
  markets: '<path d="M6 4.5v3M6 16.5v3"/><rect x="4" y="7.5" width="4" height="9" rx=".8"/><path d="M12 9v2.5M12 17v2.5"/><rect x="10" y="11.5" width="4" height="5.5" rx=".8"/><path class="ac" d="M18 3v2.5M18 13.5v3"/><rect class="acs" x="16" y="5.5" width="4" height="8" rx=".8"/>',
  launch: '<path d="M12 2.8c3 2 4.5 5.2 4.5 8.8v3.2l-1.8 2H9.3l-1.8-2v-3.2c0-3.6 1.5-6.8 4.5-8.8z"/><circle cx="12" cy="10" r="1.8"/><path d="M7.5 12.8 5 15v3.5l2.8-1.4M16.5 12.8 19 15v3.5l-2.8-1.4"/><path class="acf" d="M10.3 18.4h3.4c0 1.5-.6 2.6-1.7 3.4-1.1-.8-1.7-1.9-1.7-3.4z"/>',
  swap: '<path class="ac" d="M4.5 8h14M15 4.5 18.5 8 15 11.5"/><path d="M19.5 16h-14M9 12.5 5.5 16 9 19.5"/>',
  portfolio: '<path d="M18 7V5.8A1.8 1.8 0 0 0 16.2 4H6a2.5 2.5 0 0 0-2.5 2.5v11A2.5 2.5 0 0 0 6 20h12.5a2 2 0 0 0 2-2v-1.8M20.5 10.8V9a2 2 0 0 0-2-2H6a2.5 2.5 0 0 1-2.5-2.5"/><rect class="acs" x="14.2" y="10.8" width="7" height="5.4" rx="1.4"/><circle class="acf" cx="16.9" cy="13.5" r=".9"/>',
  proof: '<path d="M12 3 19 5.8v5.4c0 4.5-3 8.3-7 9.8-4-1.5-7-5.3-7-9.8V5.8z"/><path class="ac" d="M8.8 12.2l2.2 2.2 4.4-4.5"/>',
  docs: '<path d="M3.5 6c2.8-1.2 5.6-1.1 8.5.6v13.2c-2.9-1.6-5.7-1.7-8.5-.5zM20.5 6c-2.8-1.2-5.6-1.1-8.5.6v13.2c2.9-1.6 5.7-1.7 8.5-.5z"/><path class="acf" d="M15 5.3h3.2v6.4l-1.6-1.2-1.6 1.2z"/>',
  watch: '<path class="acs" d="M12 3.2l2.7 5.5 6 .9-4.35 4.25 1.03 6L12 17.02 6.62 19.85l1.03-6L3.3 9.6l6-.9z"/>',
  privacy: '<path d="M3 12s3.4-6 9-6 9 6 9 6-3.4 6-9 6-9-6-9-6z"/><circle cx="12" cy="12" r="2.6"/><path class="ac" d="M4.5 4.5l15 15"/>',
  install: '<path d="M4.5 15v3.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V15"/><path class="ac" d="M12 3.5v11M7.5 10 12 14.5 16.5 10"/>',
  theme: '<circle cx="12" cy="12" r="8.5"/><path class="acf" d="M12 3.5a8.5 8.5 0 0 1 0 17z"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M5 7.5h14M5 16.5h14"/><path class="ac" d="M12 3.5c2.3 2.3 3.5 5.1 3.5 8.5s-1.2 6.2-3.5 8.5c-2.3-2.3-3.5-5.1-3.5-8.5s1.2-6.2 3.5-8.5z"/>',
};
export function tileGlyph(name) {
  return `<svg class="g tg" viewBox="0 0 24 24" aria-hidden="true" focusable="false" ${S} stroke-width="1.6">${TILES[name] || ''}</svg>`;
}

export function glyph(name, v = 'o', cls = '') {
  const g = GLYPHS[name]; if (!g) return '';
  const body = g[v] || g.o;
  const attrs = v === 'f' && g.f ? 'fill="currentColor"' : `${S} stroke-width="1.75"`;
  return `<svg class="g ${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false" ${attrs}>${body}</svg>`;
}

export function paintGlyphs(root = document) {
  root.querySelectorAll('[data-g]').forEach((el) => {
    if (el.dataset.gDone) return;
    const n = el.dataset.g, v = el.dataset.gv || 'o';
    el.innerHTML = v === 't' ? tileGlyph(n) : v === 'fo' ? glyph(n, 'o', 'go') + glyph(n, 'f', 'gf') : glyph(n, v);
    el.dataset.gDone = '1';
  });
}
paintGlyphs();
