// Adapter for the vendored chat panel (./chat.js imports el from here). This is
// the World's el() helper, copied as is; the rest of the World's app.js (its page
// chrome) is not part of the pad. See ../NOTICE.md.

export function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue
    if (k === 'class') node.className = v
    else if (k === 'html') throw new Error('el(): raw HTML is not allowed in Monero mode')
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v)
    else node.setAttribute(k, v === true ? '' : String(v))
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue
    node.append(kid.nodeType ? kid : document.createTextNode(String(kid)))
  }
  return node
}
