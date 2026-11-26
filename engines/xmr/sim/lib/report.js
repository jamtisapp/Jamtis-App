// Rendering. No arithmetic on money happens here either: XMR formatting is the
// product's own `formatXmr`, so a number printed in a report is the number a
// user would have been shown.

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatXmr } from '../../server/book.js'

export const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'out')

export const xmr = (atomic) => formatXmr(atomic ?? 0n)

export const pct = (n, digits = 1) => `${(n * 100).toFixed(digits)}%`

export const bps = (v) => (v === null || v === undefined ? '-' : `${Number(v) / 100}%`)

/** A markdown table wide enough to read in Discord without horizontal scroll. */
export function table(rows, columns) {
  if (rows.length === 0) return '_no rows_'
  const header = columns.map((c) => c.label)
  const body = rows.map((r) => columns.map((c) => String(c.value(r) ?? '')))
  const widths = header.map((h, i) =>
    Math.max(h.length, ...body.map((line) => line[i].length)),
  )
  const line = (cells) => `| ${cells.map((c, i) => c.padEnd(widths[i])).join(' | ')} |`
  return [
    line(header),
    `|${widths.map((w) => '-'.repeat(w + 2)).join('|')}|`,
    ...body.map(line),
  ].join('\n')
}

const replacer = (_key, value) => (typeof value === 'bigint' ? String(value) : value)

export function writeArtifacts(name, payload) {
  mkdirSync(OUT_DIR, { recursive: true })
  const jsonPath = join(OUT_DIR, `${name}.json`)
  writeFileSync(jsonPath, JSON.stringify(payload, replacer, 2))
  return jsonPath
}

/** Flat CSV of whatever rows an experiment considers its result. */
export function writeCsv(name, rows) {
  if (rows.length === 0) return null
  mkdirSync(OUT_DIR, { recursive: true })
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))]
  const escape = (v) => {
    const s = typeof v === 'bigint' ? String(v) : String(v ?? '')
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const csv = [keys.join(','), ...rows.map((r) => keys.map((k) => escape(r[k])).join(','))].join('\n')
  const path = join(OUT_DIR, `${name}.csv`)
  writeFileSync(path, csv)
  return path
}

export function heading(text) {
  return `\n${text}\n${'='.repeat(text.length)}`
}

/** Mean and spread across repeated seeds, so a single lucky run cannot speak. */
export function acrossSeeds(values) {
  const nums = values.map(Number)
  const mean = nums.reduce((s, v) => s + v, 0) / (nums.length || 1)
  const lo = Math.min(...nums)
  const hi = Math.max(...nums)
  return { mean, lo, hi, n: nums.length }
}

export const fmtSpread = (s, digits = 2) =>
  `${s.mean.toFixed(digits)} (${s.lo.toFixed(digits)}–${s.hi.toFixed(digits)})`
