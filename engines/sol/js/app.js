/* Shared chrome + renderers. No framework, no build. */

import { market, WXMR, SORTS, money, compact, pct, age, count, ago } from "./data.js";
export { mountChrome } from './shell.js';
import { t } from './i18n.js';

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "html") node.innerHTML = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

/** The live rail. A cell whose number cannot be sourced is never rendered. */
export function renderRail(m) {
  const rail = $("[data-rail]");
  if (!rail) return;
  const coins = m.coins || [];
  const vol24 = coins.reduce((s, c) => s + c.vol24, 0);
  const liq = coins.reduce((s, c) => s + c.liq, 0);
  const graduated = coins.filter((c) => c.stage === "graduated").length;
  const buyers = coins.reduce((s, c) => s + c.tx24, 0);

  const cells = [
    { k: "Volume 24h", v: money(vol24), hero: true },
    { k: "Liquidity", v: money(liq) },
    { k: "Coins live", v: count(coins.length) },
    { k: "Graduated", v: count(graduated) },
    { k: "Trades 24h", v: count(buyers) },
  ];

  rail.innerHTML = "";
  rail.append(
    el("div", { class: "rail__in" },
      ...cells.map((c) =>
        el("div", { class: "rail__cell" + (c.hero ? " rail__cell--hero" : "") },
          el("span", { class: "rail__k" }, c.k),
          el("span", { class: "rail__v num" }, c.v)
        )
      )
    )
  );
}

/** Freshness stamp. Makes it impossible to mistake a stale or failed fetch for live data. */
export function renderFreshness(m) {
  const host = $("[data-fresh]");
  if (!host) return;
  const failed = !!m.error;
  host.innerHTML = "";
  host.append(
    el("span", { class: "badge " + (failed ? "badge--dead" : "badge--live") }, failed ? t("c.fresh.down") : t("c.fresh.live")),
    el("span", { class: "dim", style: "font-size:11px" },
      failed ? t("c.fresh.downBody")
             : t("c.fresh.src", { ago: ago(m.fetchedAt) }) + (m.partial ? " · " + t("c.fresh.rechecked") : ""))
  );
}

export function coinRow(c, { showFee = false } = {}) {
  const chgCls = c.chg24 > 0 ? "up" : c.chg24 < 0 ? "down" : "dim";
  const row = el("a", { class: "coin", href: "coin.html?mint=" + c.mint },
    el("span", { class: "coin__av" },
      c.image ? el("img", { src: c.image, alt: "", loading: "lazy", width: 34, height: 34 })
              : (c.symbol || "?").replace(/^\$/, "").slice(0, 4).toUpperCase()
    ),
    el("span", { class: "coin__id" },
      el("span", { class: "coin__sym" },
        el("span", {}, "$" + c.symbol),
        el("span", { class: "chip " + (c.stage === "curved" ? "chip--curved" : "chip--grad") }, c.stageLabel)
      ),
      el("span", { class: "coin__name" }, c.name)
    ),
    el("span", { class: "coin__fig" },
      showFee
        ? [el("span", { class: "coin__mc" }, money(creatorFee(c))),
           el("span", { class: "coin__chg dim" }, "2% model · not earned")]
        : [el("span", { class: "coin__mc" }, money(c.mc)),
           el("span", { class: "coin__chg " + chgCls }, pct(c.chg24))]
    )
  );
  return row;
}

export function skeleton(n = 6) {
  const host = el("div", {});
  for (let i = 0; i < n; i++) host.append(el("div", { class: "skel" }, el("i", {}), el("i", {})));
  return host;
}

export function emptyState(img, title, body) {
  return el("div", { class: "state" },
    img ? el("img", { src: img, alt: "", class: "mo-px mo-empty-art" }) : null,
    el("h3", {}, title),
    el("p", {}, body)
  );
}

const TAB_FILTERS = {
  bloom: () => true,
  curved: (c) => c.stage === "curved",
  graduated: (c) => c.stage === "graduated",
  fresh: (c) => (c.createdDays ?? 99) <= 1,
  busy: (c) => c.vol24 > 0,
  fees: (c) => c.vol24 > 0,
};

/** The creator fee is 2.00% of every trade. It is the only number on this site
 *  that is ours rather than the market's, so the fee tab shows it directly. */
export const CREATOR_FEE = 0.02;
export const creatorFee = (c) => c.vol24 * CREATOR_FEE;

/** Renders the panel body for the active tab + sort. */
export function renderList(host, m, { filter = "bloom", sort = "vol24", limit = 24, onRetry } = {}) {
  host.innerHTML = "";
  const retry = () => onRetry && onRetry();

  if (m.error) {
    host.append(emptyState(null, "No feed right now",
      "DexScreener did not answer. Nothing is being invented in its place."));
    host.lastChild.append(el("button", { class: "btn btn--ghost", onClick: retry }, "Try again"));
    return;
  }
  let coins = [...(m.coins || [])];
  if (!coins.length) {
    host.append(emptyState(null, "No wXMR coins yet",
      "Nothing is quoted in wXMR on the venues this reads. Plant the first one."));
    host.lastChild.append(el("button", { class: "btn btn--ghost", onClick: retry }, "Check again"));
    return;
  }
  coins = coins.filter(TAB_FILTERS[filter] || TAB_FILTERS.bloom);
  if (filter === "fees") coins.sort((a, b) => creatorFee(b) - creatorFee(a));
  else coins.sort(SORTS[sort] || SORTS.vol24);
  if (!coins.length) {
    host.append(emptyState(null, "Nothing in this lane",
      "No coin matches that filter yet."));
    return;
  }
  const showFee = filter === "fees";
  const list = el("div", { class: "coins" }, ...coins.slice(0, limit).map((c) => coinRow(c, { showFee })));
  host.append(list, el("div", { style: "padding:14px 18px;border-top:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:12px" },
    el("span", { class: "dim", style: "font-size:11px" },
      showFee
        ? "Hypothetical 2% of reported volume. Not fees earned by this launchpad or verified for these coins."
        : "Showing " + Math.min(limit, coins.length) + " of " + coins.length + " coins quoted in wXMR."),
    el("button", { class: "btn btn--ghost", style: "min-height:34px;padding:0 12px;font-size:12px", onClick: retry }, "Refresh")
  ));
}

export { market, WXMR, money, compact, pct, age, count, ago };
