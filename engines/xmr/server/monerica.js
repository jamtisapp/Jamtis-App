// Parser for Monerica directory pages.
//
// Kept as pure functions so it can be tested against saved fixtures instead of
// against the live site. HTML parsing by regex is fragile by nature, so every
// field returns '' when it cannot be found, and the crawler refuses to store a
// row that has no name — a half-parsed row is worse than no row.

import { isSafeUrl } from './directory.js'

const strip = (html) =>
  String(html ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#039;/g, "'")
    .replace(/&#8209;/g, '-')
    // Monerica marks status with emoji as numeric entities (verified, scam, and
    // so on). Decoding them keeps that signal instead of storing "&#9989;".
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/\s+/g, ' ')
    .trim()

/** Value cell of a `<th>Label</th><td>value</td>` row in the entry meta table. */
function metaCell(html, label) {
  const re = new RegExp(
    `<th[^>]*>\\s*${label}\\s*</th>\\s*<td[^>]*>([\\s\\S]*?)</td>`,
    'i',
  )
  const m = re.exec(html)
  return m ? m[1] : ''
}

function metaText(html, label) {
  return strip(metaCell(html, label))
}

/**
 * A link out of the entry table, or '' when it is not one we would render.
 *
 * This is a crawl of a third-party site, so every href in it is written by the
 * listing's author. A Website cell of `<a href="javascript:...">` was stored
 * verbatim and rendered as a live link (red team M11), so the same isSafeUrl
 * the correction path uses is applied here: http, https or onion, or nothing.
 */
function metaHref(html, label) {
  const cell = metaCell(html, label)
  const m = /href="([^"]+)"/i.exec(cell)
  const raw = m ? m[1].replace(/&amp;/g, '&').trim() : strip(cell)
  return isSafeUrl(raw) ? raw : ''
}

export function parseEntry(html, sourceUrl = '') {
  const slug = (/\/site\/([a-z0-9-]+)/i.exec(sourceUrl) ?? [])[1] ?? ''

  const name =
    metaText(html, 'Name') ||
    strip((/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html) ?? [])[1] ?? '')

  // Breadcrumb: Home / Category / Subcategory / This entry
  const crumbs = [...html.matchAll(/<li class="breadcrumb-item"[^>]*>([\s\S]*?)<\/li>/gi)]
    .map((m) => strip(m[1]))
    .filter((t) => t && t.toLowerCase() !== 'home')
  const category = crumbs.length > 1 ? crumbs[0] : ''
  const subcategory = crumbs.length > 2 ? crumbs[1] : ''

  const descMatch =
    /<div class="entry-section">\s*<h3>\s*Description\s*<\/h3>\s*<p[^>]*>([\s\S]*?)<\/p>/i.exec(html)

  const kycMatch = /entry-kyc-policy"[^>]*>\s*<strong>\s*KYC Policy:\s*<\/strong>([\s\S]*?)<\/div>/i.exec(html)

  // NOTE: the page's own `onion-location` meta is Monerica's onion mirror of
  // this page, not the listed service's onion. Storing that would attribute
  // Monerica's address to somebody else's business, so only an explicit Onion
  // row in the entry table counts.
  const onion = metaHref(html, 'Onion')

  const idMatch = /name="directoryEntryId" value="(\d+)"/i.exec(html)

  const verified = /has been verified by Monerica/i.test(html)

  return {
    slug,
    sourceUrl,
    sourceId: idMatch ? idMatch[1] : '',
    name,
    website: metaHref(html, 'Website'),
    onion: /\.onion/i.test(onion) ? onion : '',
    description: descMatch ? strip(descMatch[1]) : '',
    category,
    subcategory,
    kycPolicy: kycMatch ? strip(kycMatch[1]) : '',
    status: metaText(html, 'Status'),
    founded: metaText(html, 'Founded'),
    sourceAdded: metaText(html, 'Added On'),
    sourceUpdated: metaText(html, 'Last Updated'),
    sourceVerified: verified,
  }
}

export function parseSitemap(xml) {
  return [...String(xml).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim())
}

export const isEntryUrl = (url) => /\/site\/[a-z0-9-]+\/?$/i.test(url)
