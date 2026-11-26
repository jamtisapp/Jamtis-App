// Project links: the Website, X, Telegram and GitHub a creator publishes.
// Loaded unchanged by the book and by the browser, so the form check and the
// book can never disagree about what is a valid link or what it looks like.
//
// A link here is shown to people deciding whether to send money. So the rule
// is not "looks like a URL", it is "we can say exactly where it goes":
//
//   - printable ASCII only. A non-ASCII character anywhere, a punycode label
//     (xn--) anywhere, and therefore every IDN homograph and mixed-script host,
//     is refused rather than rendered.
//   - the book parses the address itself, with one grammar, instead of
//     handing it to a URL parser whose IPv4, IDN and backslash rules differ
//     between implementations.
//   - no userinfo (user@host), no port other than the scheme's own, no IP
//     literal in any notation, no trailing dot, no empty label, no encoded
//     slash, backslash, dot or NUL, no dot segments.
//   - X, Telegram and GitHub must name a profile on exactly that site, and
//     are rewritten to one canonical https:// form, so the same account can
//     only ever be written one way.
//
// The canonical string is what is stored, signed and shown.

export const LINK_FIELDS = Object.freeze(['website', 'x', 'telegram', 'github'])

/** Longest input looked at, and longest canonical link stored (one op string). */
export const MAX_LINK_INPUT = 300
export const MAX_LINK_LENGTH = 255

export const LINK_LABELS = Object.freeze({ website: 'Website', x: 'X', telegram: 'Telegram', github: 'GitHub' })

export class LinkError extends Error {
  constructor(field, message) {
    super(message)
    this.field = field
    this.status = 400
  }
}

// Paths on the three sites that are pages of the site, not accounts.
const X_RESERVED = new Set([
  'home', 'explore', 'i', 'intent', 'search', 'settings', 'share', 'login', 'logout', 'signup',
  'messages', 'notifications', 'compose', 'hashtag', 'tos', 'privacy', 'about', 'download',
])
const TG_RESERVED = new Set([
  'joinchat', 'addstickers', 'addemoji', 'addtheme', 'addlist', 'share', 'proxy', 'socks',
  'setlanguage', 'confirmphone', 'contact', 'invoice', 'login', 'boost', 'iv',
])
const GH_RESERVED = new Set([
  'about', 'account', 'apps', 'codespaces', 'collections', 'contact', 'dashboard', 'enterprise',
  'events', 'explore', 'features', 'issues', 'join', 'login', 'logout', 'marketplace', 'new',
  'notifications', 'orgs', 'organizations', 'pricing', 'pulls', 'search', 'security', 'settings',
  'site', 'sponsors', 'topics', 'trending',
])

// Names that are never a public host, even when they parse.
const PRIVATE_TLDS = new Set(['localhost', 'local', 'internal', 'lan', 'intranet', 'corp', 'home', 'arpa', 'invalid'])

const SAFE_CHARS = /^[\x21-\x7e]+$/
// Characters a link never needs and markup or parsers treat specially.
const BAD_CHARS = /[<>"'`\\{}|^]/
// Percent-escapes that smuggle a separator, a dot, a NUL or another escape.
const BAD_ESCAPE = /%(?:2f|5c|2e|25|00|0[0-9a-f]|1[0-9a-f]|7f)/i
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const ONION = /^(?:[a-z2-7]{16}|[a-z2-7]{56})\.onion$/

function prelude(field, value) {
  const v = String(value ?? '').trim()
  if (!v) return ''
  if (v.length > MAX_LINK_INPUT) throw new LinkError(field, `${LINK_LABELS[field]} link is longer than ${MAX_LINK_INPUT} characters`)
  if (!SAFE_CHARS.test(v)) {
    throw new LinkError(field, `${LINK_LABELS[field]} link may contain only plain ASCII characters, no spaces: lookalike letters from other alphabets are refused`)
  }
  if (BAD_CHARS.test(v)) throw new LinkError(field, `${LINK_LABELS[field]} link contains a character links never need`)
  if (/%(?![0-9a-f]{2})/i.test(v) || BAD_ESCAPE.test(v)) {
    throw new LinkError(field, `${LINK_LABELS[field]} link contains an encoded slash, dot or control character`)
  }
  return v
}

/**
 * Split `scheme://authority/rest` with one grammar. Returns null when the
 * input has no scheme. Refuses any scheme but http and https.
 */
function split(field, v) {
  const s = /^([a-z][a-z0-9+.-]*):/i.exec(v)
  if (!s) return null
  const scheme = s[1].toLowerCase()
  if (scheme !== 'https' && scheme !== 'http') {
    throw new LinkError(
      field,
      field === 'website'
        ? `Website must be an http, https or .onion address (plain http only for .onion); ${scheme}: is refused`
        : `${LINK_LABELS[field]} link must be an https address; ${scheme}: is refused`,
    )
  }
  const m = /^https?:\/\/([^/?#]*)(.*)$/i.exec(v)
  if (!m) throw new LinkError(field, `${LINK_LABELS[field]} link must look like https://name/...`)
  return { scheme, authority: m[1], rest: m[2] }
}

/** host[:port] with no userinfo. Lowercased host, numeric port or null. */
function authorityOf(field, authority) {
  if (authority.includes('@')) {
    throw new LinkError(field, `${LINK_LABELS[field]} link has a user@ part before the host: that hides the real destination, so it is refused`)
  }
  const m = /^([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?$/.exec(authority)
  if (!m) throw new LinkError(field, `${LINK_LABELS[field]} link does not have a plain host name`)
  return { host: m[1].toLowerCase(), port: m[2] === undefined ? null : Number(m[2]) }
}

/** A public DNS name: labels, a letters-only TLD, no punycode, no trailing dot. */
function assertDnsName(field, host) {
  if (host.length > 253) throw new LinkError(field, `${LINK_LABELS[field]} host name is too long`)
  if (host.endsWith('.')) throw new LinkError(field, `${LINK_LABELS[field]} host must not end with a dot`)
  const labels = host.split('.')
  if (labels.length < 2) throw new LinkError(field, `${LINK_LABELS[field]} host must be a full domain name like example.org`)
  for (const l of labels) {
    if (!l) throw new LinkError(field, `${LINK_LABELS[field]} host has an empty part`)
    if (!LABEL.test(l)) throw new LinkError(field, `${LINK_LABELS[field]} host part "${l}" is not a valid domain label`)
    if (l.startsWith('xn--')) {
      throw new LinkError(field, `${LINK_LABELS[field]} host uses punycode (xn--), which can disguise a lookalike domain, so it is refused`)
    }
  }
  const tld = labels.at(-1)
  if (!/^[a-z]{2,63}$/.test(tld)) {
    throw new LinkError(field, `${LINK_LABELS[field]} host must be a domain name, not a numeric or IP address`)
  }
  if (PRIVATE_TLDS.has(tld)) throw new LinkError(field, `${LINK_LABELS[field]} host is a private name, not a public site`)
}

/** Path, query and fragment: must start with / ? or #, no dot segments. */
function assertTail(field, rest) {
  if (rest === '') return
  if (!/^[/?#]/.test(rest)) throw new LinkError(field, `${LINK_LABELS[field]} link is malformed after the host`)
  const path = rest.split(/[?#]/, 1)[0]
  if (/(^|\/)\.{1,2}(\/|$)/.test(path)) throw new LinkError(field, `${LINK_LABELS[field]} link contains ./ or ../ path tricks`)
  if (path.startsWith('//')) throw new LinkError(field, `${LINK_LABELS[field]} link path must not start with //`)
}

function website(v) {
  const f = 'website'
  let parts = split(f, v)
  if (!parts) {
    // A bare onion address, as the create form has always accepted.
    const m = /^([^/?#]+)(.*)$/.exec(v)
    if (!m || !ONION.test(m[1].toLowerCase())) {
      throw new LinkError(f, 'Website must be an https:// address or an .onion address')
    }
    parts = { scheme: 'http', authority: m[1], rest: m[2] }
  }
  const { host, port } = authorityOf(f, parts.authority)
  const onion = host.endsWith('.onion')
  if (onion) {
    if (!ONION.test(host)) throw new LinkError(f, 'Website onion address must be a 16- or 56-character .onion name, with no subdomain')
  } else {
    if (parts.scheme !== 'https') throw new LinkError(f, 'Website must use https:// (plain http is accepted only for .onion addresses)')
    assertDnsName(f, host)
  }
  const defaultPort = parts.scheme === 'https' ? 443 : 80
  if (port !== null && port !== defaultPort) throw new LinkError(f, `Website must not name a port (only ${defaultPort}, the default, is allowed)`)
  assertTail(f, parts.rest)
  return `${parts.scheme}://${host}${parts.rest}`
}

/** For the three named sites: the host (one of `hosts`) and the path segments. */
function siteParts(field, v, hosts) {
  let parts = split(field, v)
  if (!parts) {
    const m = /^([^/?#]+)(.*)$/.exec(v)
    if (!m) throw new LinkError(field, `${LINK_LABELS[field]} link is malformed`)
    parts = { scheme: 'https', authority: m[1], rest: m[2] }
  }
  const { host, port } = authorityOf(field, parts.authority)
  const bare = host.replace(/^(www|mobile)\./, '')
  if (!hosts.includes(bare)) {
    throw new LinkError(field, `${LINK_LABELS[field]} link must be on ${hosts.join(' or ')}, not ${host}`)
  }
  if (port !== null && port !== (parts.scheme === 'https' ? 443 : 80)) throw new LinkError(field, `${LINK_LABELS[field]} link must not name a port`)
  assertTail(field, parts.rest)
  // Query and fragment (tracking tags such as ?s=21) never change which
  // account it is, so they are dropped from the canonical form.
  const path = parts.rest.split(/[?#]/, 1)[0]
  const segments = path.split('/').filter((s, i, a) => !(s === '' && (i === 0 || i === a.length - 1)))
  if (segments.some((s) => s === '')) throw new LinkError(field, `${LINK_LABELS[field]} link has an empty path part`)
  return segments
}

function xLink(v) {
  const f = 'x'
  let handle
  if (v.startsWith('@')) handle = v.slice(1)
  else {
    const seg = siteParts(f, v, ['x.com', 'twitter.com'])
    if (seg.length !== 1) throw new LinkError(f, 'X link must be a profile: x.com/<handle> or @handle')
    handle = seg[0]
  }
  if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) throw new LinkError(f, 'an X handle is 1 to 15 letters, digits or underscores')
  if (X_RESERVED.has(handle.toLowerCase())) throw new LinkError(f, `x.com/${handle} is a page of X, not an account`)
  return `https://x.com/${handle.toLowerCase()}`
}

function telegramLink(v) {
  const f = 'telegram'
  let name
  if (v.startsWith('@')) name = v.slice(1)
  else {
    const seg = siteParts(f, v, ['t.me', 'telegram.me'])
    if (seg.length !== 1) throw new LinkError(f, 'Telegram link must be a public name: t.me/<name> or @name (invite links are refused: they can be swapped silently)')
    name = seg[0]
  }
  if (name.startsWith('+')) throw new LinkError(f, 'Telegram invite links are refused; publish the public t.me/<name> instead')
  // Telegram public names: 5 to 32 of a-z, 0-9 and _, starting with a letter,
  // not ending with _ and with no __.
  if (!/^[A-Za-z][A-Za-z0-9_]{3,30}[A-Za-z0-9]$/.test(name) || name.includes('__')) {
    throw new LinkError(f, 'a Telegram name is 5 to 32 letters, digits or underscores, starting with a letter and not ending with _')
  }
  if (TG_RESERVED.has(name.toLowerCase())) throw new LinkError(f, `t.me/${name} is a page of Telegram, not a channel or group`)
  return `https://t.me/${name.toLowerCase()}`
}

function githubLink(v) {
  const f = 'github'
  const seg = siteParts(f, v, ['github.com'])
  if (seg.length < 1 || seg.length > 2) throw new LinkError(f, 'GitHub link must be github.com/<owner> or github.com/<owner>/<repo>')
  const [owner, repoRaw] = seg
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(owner)) {
    throw new LinkError(f, 'a GitHub owner is 1 to 39 letters, digits or single hyphens, not starting or ending with a hyphen')
  }
  if (GH_RESERVED.has(owner.toLowerCase())) throw new LinkError(f, `github.com/${owner} is a page of GitHub, not an account`)
  if (repoRaw === undefined) return `https://github.com/${owner.toLowerCase()}`
  const repo = repoRaw.replace(/\.git$/i, '')
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo) || /^\.+$/.test(repo)) {
    throw new LinkError(f, 'a GitHub repository name is 1 to 100 letters, digits, dots, hyphens or underscores')
  }
  return `https://github.com/${owner.toLowerCase()}/${repo.toLowerCase()}`
}

const CANON = { website, x: xLink, telegram: telegramLink, github: githubLink }

/**
 * The canonical form of one link, '' for an empty one. Throws LinkError with
 * a sentence a creator can act on.
 */
export function canonicalLink(field, value) {
  if (!Object.hasOwn(CANON, field)) throw new LinkError(field, `${field} is not a link this book shows`)
  const v = prelude(field, value)
  if (!v) return ''
  const out = CANON[field](v)
  if (out.length > MAX_LINK_LENGTH) throw new LinkError(field, `${LINK_LABELS[field]} link is longer than ${MAX_LINK_LENGTH} characters`)
  return out
}

/** Every field of LINK_FIELDS that is set, canonical, in a fixed order. */
export function canonicalLinks(input = {}) {
  const out = {}
  for (const field of LINK_FIELDS) {
    const v = canonicalLink(field, input?.[field])
    if (v) out[field] = v
  }
  return out
}

/** True when `value` is already exactly its own canonical form. */
export function isCanonical(field, value) {
  try {
    return canonicalLink(field, value) === value
  } catch {
    return false
  }
}

/** The host a canonical link really goes to, for showing next to it. */
export function linkHost(url) {
  const m = /^https?:\/\/([^/?#]+)/i.exec(String(url ?? ''))
  return m ? m[1].toLowerCase() : ''
}
