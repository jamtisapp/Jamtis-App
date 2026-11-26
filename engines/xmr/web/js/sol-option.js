// Exactly one way to add funds with SOL is offered at a time.
//
// The one-tap flow (addfunds.js) needs a swap provider on this book; the
// ChangeNOW widget (changenow-mount.js) is the stopgap for books without one.
// Both ask this module, so a page never shows two competing SOL buttons.

let cached = null

/** True when this book has a swap provider for the one-tap flow (GET /api/swap/policy). */
export function oneTapEnabled(fetchImpl = globalThis.fetch) {
  cached ??= (async () => {
    try {
      const res = await fetchImpl('/api/swap/policy', { headers: { accept: 'application/json' } })
      if (!res.ok) return false
      const body = await res.json()
      return body?.data?.enabled === true
    } catch {
      return false
    }
  })()
  return cached
}

/** Tests only: forget the cached answer. */
export function resetSolOption() {
  cached = null
}
