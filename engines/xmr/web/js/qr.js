// A payment address as a QR code: crisp SVG squares on white, built with DOM
// calls (no innerHTML), from the vendored MIT encoder in /vendor/uqr.js.

import { encode } from '../vendor/uqr.js'

export function drawQr(host, text) {
  const qr = encode(text, { ecc: 'M', border: 2 })
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', `0 0 ${qr.size} ${qr.size}`)
  svg.setAttribute('shape-rendering', 'crispEdges')
  svg.setAttribute('aria-hidden', 'true')
  let d = ''
  qr.data.forEach((row, y) =>
    row.forEach((on, x) => {
      if (on) d += `M${x} ${y}h1v1h-1z`
    }),
  )
  const path = document.createElementNS(NS, 'path')
  path.setAttribute('d', d)
  path.setAttribute('fill', '#111')
  svg.append(path)
  host.replaceChildren(svg)
}
