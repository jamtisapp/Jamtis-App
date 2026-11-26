import { $, ATOMIC, api, copy, creatorPublicKey, el, health, mountBanner, setStatus, tokens, xmr } from './core.js'
import { canonicalLinks } from '/shared/links.js'
import { placeMeter } from './timeline.js'
import { BLOCK_SECONDS, blocksAsTime, curveCost, unitsForCost } from './fund.js'
import { drawQr } from './qr.js'
import * as bal from './balance.js'

const info = await mountBanner()

/**
 * The three things a person can start, in their words. Each is only a preset
 * of the raw venue and settlement modes; the fill mode is left alone, and the
 * raw modes stay editable under Advanced.
 */
const TYPES = {
  crowdfund: { venue: 'curve', settlement: 'escrow', label: 'Crowdfund', go: 'Start crowdfund' },
  fair: { venue: 'curve', settlement: 'instant', label: 'Fair launch', go: 'Start coin' },
  pool: { venue: 'pool', settlement: 'instant', label: 'Pool launch', go: 'Start coin' },
}
const BLOCKS_PER_DAY = 86_400 / BLOCK_SECONDS

/**
 * The launchpad pool's base LP fee tier (docs/liquidity-pool-fees.md
 * "Launchpad pools"): offered under the fee line only while the active signed
 * rules carry poolLpFee. It applies to pool trades after the project moves to
 * its pool; curve trades never pay it.
 */
function mountLpTier() {
  const r = info.poolLpFee
  const line = $('#feeline')
  if (!r || !line || $('#lptier')) return
  const pct = (bps) => `${(Number(bps) / 100).toFixed(2)}%`
  const select = el(
    'select',
    { id: 'lptier', 'aria-describedby': 'lptiernote' },
    ...r.baseTiersBps.map((b) => el('option', { value: String(b), text: `${pct(b)}${String(b) === String(r.defaultBaseBps) ? ' (standard)' : ''}` })),
  )
  select.value = String(r.defaultBaseBps)
  const note = el('p', {
    class: 'hint',
    id: 'lptiernote',
    text: `On pool trades (after your coin moves to its pool) an LP fee stays in the pool for its liquidity providers, the team's seed liquidity included: this base, plus up to ${pct(r.variableCapBps)} more after big price moves, within the ${pctOf(maxTotalBps())} ceiling. Locked at launch; curve trades never pay it.`,
  })
  line.after(el('label', { for: 'lptier' }, 'Pool LP fee (base) '), select, note)
  const poolNote = $('#poolfeenote')
  if (poolNote) {
    poolNote.textContent =
      `Once your coin is in its trading pool, every pool trade pays the same platform fee and your share (fitted so the total stays within ${pctOf(maxTotalBps())}), plus the LP fee you pick above, which stays in the pool for its liquidity providers, the team\u2019s seed liquidity included.`
  }
}
let type = new URLSearchParams(location.search).get('type')
if (!Object.hasOwn(TYPES, type)) type = null

/** The wizard's step sections; a step not used by this type is skipped. */
const STEP_EL = {
  type: () => $('#steptype'),
  name: () => $('#stepname'),
  goal: () => $('#goalstep'),
  seed: () => $('#seedstep'),
  fee: () => $('#creatorfee'),
  review: () => $('#reviewstep'),
}
const STEP_LABEL = { type: 'Type', name: 'Name', goal: 'Goal', seed: 'Seed', fee: 'Share', review: 'Review' }
// Arriving from a home door means the type is already picked.
let stepAt = type ? 1 : 0

/** The type the current raw modes amount to. */
function typeOf(modes) {
  if (modes.settlement === 'escrow') return 'crowdfund'
  return modes.venue === 'pool' ? 'pool' : 'fair'
}
const form = $('#form')
const status = $('#status')
const submit = $('#submit')
const preview = $('#preview')

/**
 * The three launch axes. The option values and every word of help text come
 * from /api/health, so the server stays the only place a mode is described.
 */
const AXES = [
  { key: 'venue', legend: 'How the price works' },
  { key: 'settlement', legend: 'When buys count' },
  { key: 'fill', legend: 'How buys fill' },
]

/**
 * One-line versions for the cards. The server's full description of every
 * mode is still on the page, under "What these options mean"; a mode this
 * page has no short line for shows the server's words instead.
 */
const SHORT = {
  venue: {
    curve: 'Price climbs as people buy, then it moves to a pool.',
    pool: 'Starts as a trading pool that you fund.',
  },
  settlement: {
    instant: 'Buys count right away.',
    escrow: 'Money waits until a goal is hit. Miss it and everyone is refunded.',
  },
  fill: {
    continuous: 'Each buy fills on its own.',
    sealed: 'Buys pile up and all fill at one price.',
  },
}

/** venue=pool plus settlement=escrow is refused by the server, so it is refused here too. */
const CLASH_NOTE =
  'A pool launch is funded by its creator up front, so there is nothing to escrow. Escrow needs a curve launch; a pool launch needs instant settlement.'

const chosen = {}
let helpOpen = false

if (!info) {
  submit.disabled = true
} else if (!info.modes || !info.defaultModes) {
  submit.disabled = true
  setStatus(
    status,
    'bad',
    'This book does not report its launch modes, so this page cannot offer them. The server is older than this page.',
  )
} else {
  const d = info.curveDefaults
  $('#supply').placeholder = d.supply
  if (info.graduationReserveAtomic !== undefined) {
    $('#gradnote').textContent = `Every coin moves to its trading pool when ${xmr(info.graduationReserveAtomic)} XMR is in. The point at which that happens follows from the price and slope below; it is not set separately.`
  }
  $('#basePrice').placeholder = d.basePrice
  $('#slope').placeholder = d.slope
  $('#feeline').textContent = `Create fee: ${xmr(info.fees.createAtomic)} XMR, paid once. Every buy and sell also pays a ${pctOf(info.fees.buyBps)} platform fee, plus your share.`
  $('#creatormax').textContent = pctOf(maxCreatorRecipientBps()).replace('%', '')
  $('#rewardsmax').textContent = pctOf(maxHolderRewardsBps()).replace('%', '')
  mountLpTier()
  for (const axis of AXES) chosen[axis.key] = info.defaultModes[axis.key]
  if (type) Object.assign(chosen, { venue: TYPES[type].venue, settlement: TYPES[type].settlement })
  $('#seedhint').textContent = `A pool launch needs at least ${xmr(minSeedAtomic())} XMR. This is not a charge: it becomes the pool's opening reserve.`
  for (const radio of document.querySelectorAll('input[name="type"]')) {
    radio.checked = radio.value === type
    radio.addEventListener('change', () => {
      type = radio.value
      Object.assign(chosen, { venue: TYPES[type].venue, settlement: TYPES[type].settlement })
      const url = new URL(location.href)
      url.searchParams.set('type', type)
      history.replaceState(null, '', url)
      renderModes()
      syncConditionalInputs()
      renderPreview()
      renderIdentity()
    })
  }
  renderModes()
  syncConditionalInputs()
  renderPreview()
  renderIdentity()
}

// Logo and banner. Redrawn on a canvas here (so the size always fits and
// camera metadata never leaves the device), then stored by the server under
// the hash of its bytes. The identity names that file, so it is locked in.
const ART = {
  logo: { w: 512, h: 512, maxBytes: 200_000 },
  banner: { w: 1500, h: 500, maxBytes: 400_000 },
}
const art = { logo: null, banner: null }

async function drawArt(file, kind) {
  const spec = ART[kind]
  const bmp = await createImageBitmap(file).catch(() => {
    throw new Error('that file is not a picture this browser can open')
  })
  const ratio = spec.w / spec.h
  let sw = bmp.width
  let sh = bmp.height
  if (sw / sh > ratio) sw = Math.round(sh * ratio)
  else sh = Math.round(sw / ratio)
  const scale = Math.min(1, spec.w / sw)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(sw * scale))
  canvas.height = Math.max(1, Math.round(sh * scale))
  canvas.getContext('2d').drawImage(bmp, (bmp.width - sw) / 2, (bmp.height - sh) / 2, sw, sh, 0, 0, canvas.width, canvas.height)
  bmp.close?.()
  for (const [type, q] of [['image/webp', 0.9], ['image/webp', 0.75], ['image/jpeg', 0.85], ['image/jpeg', 0.65], ['image/jpeg', 0.5]]) {
    const blob = await new Promise((r) => canvas.toBlob(r, type, q))
    if (blob && blob.type === type && blob.size <= spec.maxBytes) return blob
  }
  throw new Error(`could not make the ${kind} small enough; try a simpler picture`)
}

const toBase64 = (blob) =>
  new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '')
    r.onerror = () => reject(new Error('the picture could not be read'))
    r.readAsDataURL(blob)
  })

async function pickArt(kind, input) {
  const say = $('#picStatus')
  const file = input.files?.[0]
  art[kind] = null
  paintArt()
  if (!file) return
  say.textContent = `Preparing the ${kind}…`
  try {
    const blob = await drawArt(file, kind)
    const stored = await api.uploadArt({ kind, type: blob.type, imageBase64: await toBase64(blob) })
    art[kind] = { url: stored.url, sha256: stored.sha256 }
    say.textContent = `${kind === 'logo' ? 'Logo' : 'Banner'} ready (${stored.width}×${stored.height}). It is locked into the coin when you start it.`
  } catch (err) {
    input.value = ''
    say.textContent = `The ${kind} was not added: ${err.message}`
  }
  paintArt()
}

function paintArt() {
  const img = $('#picImg')
  const logo = art.logo?.url
  img.hidden = !logo
  if (logo) img.src = logo
  $('#picAv').hidden = Boolean(logo)
  const pv = $('#pvAv')
  if (pv) {
    pv.style.backgroundImage = logo ? `url("${logo}")` : ''
    pv.style.backgroundSize = 'cover'
    pv.style.color = logo ? 'transparent' : ''
  }
  const banner = $('#bannerImg')
  banner.hidden = !art.banner
  if (art.banner) banner.src = art.banner.url
}

$('#logoFile')?.addEventListener('change', (e) => pickArt('logo', e.currentTarget))
$('#bannerFile')?.addEventListener('change', (e) => pickArt('banner', e.currentTarget))

/** The receipt's head: exactly what was typed and picked, nothing invented. */
function renderIdentity() {
  const name = $('#name').value.trim()
  const symbol = $('#symbol').value.trim().toUpperCase()
  $('#pvName').textContent = name || 'Unnamed coin'
  $('#pvSym').textContent = symbol || 'no symbol yet'
  $('#pvAv').textContent = symbol ? symbol.slice(0, 2) : '?'
  $('#picAv').textContent = symbol ? symbol.slice(0, 2) : '?'
  const host = $('#pvModes')
  if (!info?.defaultModes) return
  if (!type) {
    host.replaceChildren(el('span', { class: 'xp-badge xp-badge-wait', text: 'Pick a type' }))
    return
  }
  const cls = { crowdfund: 'xp-badge-fund', fair: 'xp-badge-curve', pool: 'xp-badge-pool' }[type]
  host.replaceChildren(
    el('span', { class: `xp-badge ${cls}`, text: TYPES[type].label }),
    ...(chosen.fill === 'sealed' ? [el('span', { class: 'xp-badge xp-badge-wait', text: 'Sealed bids' })] : []),
  )
}

for (const id of ['#name', '#symbol']) $(id).addEventListener('input', renderIdentity)

// ---------- crowdfund goal and deadline ----------

/** The goal typed in XMR, as the unit count the book decides on. Throws in plain words. */
function goalFromInput(n) {
  const atomic = toAtomic($('#goalXmr').value, 'the goal')
  if (atomic === null || atomic <= 0n) throw new Error('Set a goal in XMR.')
  const units = unitsForCost(n.basePrice, n.slope, atomic)
  if (units > n.graduateAt) {
    throw new Error(`A crowdfund goal can be at most ${xmr(n.reserve)} XMR: past that the coin moves to its trading pool.`)
  }
  const floor = minGoalUnits(n)
  if (units < floor) {
    throw new Error(`Set a goal of at least ${xmr(curveCost(n, floor))} XMR, so that no single small backer can decide it.`)
  }
  return { units, atomic: curveCost(n, units) }
}

/** Mirrors the server: a goal must take at least five minimum buys to reach. */
function minGoalUnits(n) {
  const budget = BigInt(info.minBuy?.atomic ?? info.minBuyAtomic)
  // Units one minimum buy gets at launch: the largest count whose cost fits the budget.
  let units = unitsForCost(n.basePrice, n.slope, budget)
  if (curveCost(n, units) > budget) units -= 1n
  return units * 5n + 1n
}

/** Days typed, as blocks. Blank is the 7 days the placeholder shows, sent explicitly. */
function deadlineFromInput() {
  const raw = $('#deadlineDays').value.trim() || '7'
  if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > 365) throw new Error('Days to reach the goal must be a whole number from 1 to 365.')
  return Number(raw) * BLOCKS_PER_DAY
}

for (const id of ['#goalXmr', '#deadlineDays']) $(id).addEventListener('input', () => renderPreview())

/** XMR string to atomic units, without ever touching a float. */
function toAtomic(input, what = 'amount') {
  const raw = String(input ?? '').trim()
  if (!raw) return null
  const m = /^(\d*)(?:\.(\d{0,12}))?$/.exec(raw)
  if (!m || (!m[1] && !m[2])) throw new Error(`${what} must be a number with at most 12 decimals`)
  return BigInt(m[1] || '0') * ATOMIC + BigInt((m[2] ?? '').padEnd(12, '0'))
}

// ---------- creator fee ----------

/** Basis points as a percent string, without trailing zeros: 555 -> "5.55%". */
function pctOf(bps) {
  return `${(Number(BigInt(bps ?? 0)) / 100).toFixed(2).replace(/\.?0+$/, '')}%`
}

/** The most any trade may cost, platform included, as the server reports it (5% before it does). */
function maxTotalBps() {
  return info.maxTotalBuyBps !== undefined ? BigInt(info.maxTotalBuyBps) : 500n
}

/** The most a creator may add, as the server reports it (4% before it does). */
function maxCreatorBps() {
  return info.maxCreatorBps !== undefined ? BigInt(info.maxCreatorBps) : 400n
}

/** The creator's own share may use the whole creator room (owner decision 2026-10-29). */
function maxCreatorRecipientBps() {
  return info.maxCreatorRecipientBps !== undefined ? BigInt(info.maxCreatorRecipientBps) : maxCreatorBps()
}

function maxHolderRewardsBps() {
  return info.maxHolderRewardsBps !== undefined ? BigInt(info.maxHolderRewardsBps) : 100n
}

/** A percent with at most two decimals, as basis points, without floats. */
function percentToBps(input, what) {
  const raw = String(input ?? '').trim()
  if (!raw) return 0n
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(raw)
  if (!m) throw new Error(`${what} must be a percent with at most two decimals`)
  return BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'))
}

/**
 * The creator fee as typed, validated the way the server validates it.
 * Returns { creatorBps, rewardsBps } where rewardsBps is the share of the
 * creator fee (out of 10000) for holder rewards; the rest is the creator's.
 * Those are the only two places a creator fee can go.
 */
function creatorFeeInput() {
  const creatorRecipientBps = percentToBps($('#creatorPct').value, 'the creator\u2019s share')
  if (creatorRecipientBps > maxCreatorRecipientBps()) {
    throw new Error(`the creator\u2019s share can be at most ${pctOf(maxCreatorRecipientBps())}`)
  }
  const holderRewardsBps = percentToBps($('#rewardsPct').value, 'the holder-rewards share')
  if (holderRewardsBps > maxHolderRewardsBps()) {
    throw new Error(`the holder-rewards share can be at most ${pctOf(maxHolderRewardsBps())}`)
  }
  const creatorBps = creatorRecipientBps + holderRewardsBps
  if (creatorBps > maxCreatorBps()) throw new Error(`creator and holder rewards can total at most ${pctOf(maxCreatorBps())}`)
  const rewardsBps = creatorBps === 0n ? 0n : (holderRewardsBps * 10_000n) / creatorBps
  return { creatorBps, rewardsBps, creatorRecipientBps, holderRewardsBps }
}

/** The splits the server expects: only the parts that are above zero. */
function splitsFor(fee) {
  if (fee.creatorBps === 0n) return {}
  const splits = {}
  const mine = 10_000n - fee.rewardsBps
  if (mine > 0n) splits.creator = Number(mine)
  if (fee.rewardsBps > 0n) splits.rewards = Number(fee.rewardsBps)
  return splits
}

/** The fee rows of the preview: what a buyer will actually pay, per venue. */
function feeRows() {
  let fee
  try {
    fee = creatorFeeInput()
  } catch (err) {
    return [el('p', { class: 'status status-bad', text: err.message })]
  }
  const c = fee.creatorBps
  const total = BigInt(info.fees.buyBps) + c
  const rows = [['Every buy and every sell', pctOf(total)]]
  const notes = [
    `${pctOf(info.fees.buyBps)} platform${c > 0n ? ` + ${pctOf(c)} creator\u2019s share` : ''}, the same before and after it moves to its pool. A sell also pays the network fee to send the proceeds.`,
  ]
  if (c > 0n) {
    rows.push(['To the creator', pctOf(fee.creatorRecipientBps)])
    if (fee.holderRewardsBps > 0n) rows.push(['To holder rewards', pctOf(fee.holderRewardsBps)])
    notes.push('The split is fixed at launch and can never be changed.')
  }
  return [el('h2', { text: 'What buyers pay' }), kv(rows), el('p', { class: 'muted', text: notes.join(' ') })]
}

/** Mirrors the server's floor on a pool seed, derived from the published minimum buy. */
function minSeedAtomic() {
  return BigInt(info.minBuyAtomic) * 100n
}

// ---------- mode picker ----------

/** True when picking `value` on `axis` would produce the combination the server refuses. */
function clashes(axis, value) {
  const next = { ...chosen, [axis]: value }
  return next.venue === 'pool' && next.settlement === 'escrow'
}

function renderModes() {
  const host = $('#modes')
  host.replaceChildren(
    ...AXES.map((axis) => {
      const set = el('fieldset', { class: 'modes' }, el('legend', { text: axis.legend }))
      for (const [value, description] of Object.entries(info.modes[axis.key])) {
        const id = `mode-${axis.key}-${value}`
        const blocked = clashes(axis.key, value)
        const radio = el('input', {
          type: 'radio',
          id,
          name: `mode-${axis.key}`,
          value,
        })
        radio.checked = chosen[axis.key] === value
        radio.disabled = blocked
        radio.addEventListener('change', () => {
          chosen[axis.key] = value
          type = typeOf(chosen)
          for (const t of document.querySelectorAll('input[name="type"]')) t.checked = t.value === type
          renderModes()
          syncConditionalInputs()
          renderPreview()
          renderIdentity()
          $(`#${id}`)?.focus()
        })
        set.append(
          el(
            'label',
            { class: 'opt', for: id },
            radio,
            el('span', { class: 'opt-name', text: value }),
            el('span', {
              class: 'opt-desc',
              text: blocked ? 'Not with a pool launch.' : (SHORT[axis.key]?.[value] ?? description),
            }),
          ),
        )
      }
      return set
    }),
    el(
      'details',
      { class: 'xp-modehelp' },
      el('summary', { text: 'What these options mean' }),
      ...AXES.flatMap((axis) =>
        Object.entries(info.modes[axis.key]).map(([value, description]) =>
          el('p', {}, el('b', { text: `${value}: ` }), description),
        ),
      ),
    ),
  )
  // Keep the explainer open across re-renders once someone has opened it.
  const help = host.querySelector('.xp-modehelp')
  help.open = helpOpen
  help.addEventListener('toggle', () => {
    helpOpen = help.open
  })
  const note = $('#modenote')
  const anyBlocked = AXES.some((axis) => Object.keys(info.modes[axis.key]).some((v) => clashes(axis.key, v)))
  if (anyBlocked) setStatus(note, 'warn', CLASH_NOTE)
  else setStatus(note, 'info', '')
}

// ---------- wizard: type -> name and picture -> goal or seed -> fee -> review -> pay ----------

function wizardSteps() {
  const steps = ['type', 'name']
  if (chosen.settlement === 'escrow') steps.push('goal')
  if (chosen.venue === 'pool') steps.push('seed')
  steps.push('fee', 'review')
  return steps
}

/** The optional links, canonical; throws the rule a link breaks. */
function projectLinks() {
  return canonicalLinks({
    website: $('#website').value,
    x: $('#linkx').value,
    telegram: $('#linktelegram').value,
    github: $('#linkgithub').value,
  })
}

/** Why the current step cannot be left yet, in plain words; '' when it can. */
function stepProblem(step) {
  if (step === 'type') return type ? '' : 'Pick what you are starting.'
  if (step === 'name') {
    if (!$('#name').value.trim()) return 'Give it a name.'
    if (!/^[A-Za-z0-9]{2,10}$/.test($('#symbol').value.trim())) return 'The symbol needs 2 to 10 letters or digits, like MRCHAN.'
    // The same rules the book applies (shared/links.js).
    try {
      projectLinks()
    } catch (err) {
      return err.message
    }
    return ''
  }
  try {
    if (step === 'goal') {
      goalFromInput(curveNumbers())
      deadlineFromInput()
    }
    if (step === 'seed') {
      const seed = toAtomic($('#seed').value, 'the opening XMR')
      if (seed === null || seed < minSeedAtomic()) return `Put in at least ${xmr(minSeedAtomic())} XMR to open the pool.`
    }
    if (step === 'fee') creatorFeeInput()
  } catch (err) {
    return err.message
  }
  return ''
}

function renderWizard() {
  const steps = wizardSteps()
  stepAt = Math.min(stepAt, steps.length - 1)
  const current = steps[stepAt]
  for (const [name, get] of Object.entries(STEP_EL)) {
    const node = get()
    if (!node) continue
    const i = steps.indexOf(name)
    node.hidden = i !== stepAt
    const no = node.querySelector('.xp-step-h > span[aria-hidden]')
    if (no && i >= 0) no.textContent = String(i + 1)
  }
  form.dataset.step = current
  $('#wizprogress').replaceChildren(
    ...steps.map((s, i) =>
      el('li', { 'data-state': i < stepAt ? 'done' : i === stepAt ? 'now' : 'next', 'aria-current': i === stepAt ? 'step' : null }, STEP_LABEL[s]),
    ),
  )
  $('#wizcount').textContent = `Step ${stepAt + 1} of ${steps.length}`
  const fund = chosen.settlement === 'escrow'
  $('#wizsay').textContent = {
    type: 'Not sure? A crowdfund is the safest for the people backing you.',
    name: fund ? 'Pick a name backers will recognise.' : 'Pick something short people will remember.',
    goal: 'If it falls short, everyone gets their XMR back.',
    seed: 'This is the XMR people trade against.',
    fee: 'Most people pick 1%.',
    review: 'Looks good? Start it, then pay the fee.',
  }[current]
  $('#wizback').hidden = stepAt === 0
  $('#wiznext').hidden = current === 'review'
  $('#submit').hidden = current !== 'review'
  // On a phone the bottom bar carries the main button on every step, Create included.
  $('#wizcreate').hidden = current !== 'review'
  $('#wizcreate').textContent = type ? TYPES[type].go : 'Start'
  setStatus($('#wizstatus'), 'info', null)
}

function go(delta) {
  const steps = wizardSteps()
  if (delta > 0) {
    const problem = stepProblem(steps[stepAt])
    if (problem) {
      setStatus($('#wizstatus'), 'bad', problem)
      return
    }
  }
  stepAt = Math.max(0, Math.min(steps.length - 1, stepAt + delta))
  renderWizard()
  const node = STEP_EL[wizardSteps()[stepAt]]()
  node?.querySelector('input:not([type="radio"]), select, textarea, input[type="radio"]:checked, input[type="radio"]')?.focus({ preventScroll: true })
  ;(node ?? form).scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
}
$('#wizback').addEventListener('click', () => go(-1))
$('#wiznext').addEventListener('click', () => go(1))
// Enter in a text field moves on rather than submitting half a form.
form.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches('input:not([type="radio"])') && form.dataset.step !== 'review') {
    e.preventDefault()
    go(1)
  }
})

function syncConditionalInputs() {
  form.dataset.type = type ?? ''
  const fund = chosen.settlement === 'escrow'
  const pool = chosen.venue === 'pool'
  renderWizard()
  $('#sealedbox').hidden = chosen.fill !== 'sealed'
  $('#namehead').textContent = fund ? 'Name the coin' : 'Name it'
  $('#namelabel').textContent = fund ? 'Coin name' : 'Name'
  $('#desclabel').firstChild.textContent = fund ? 'What it is for '  : 'What it is '
  $('#submit').textContent = type ? TYPES[type].go : 'Pick what you are starting'
  $('#submit').disabled = !type || !info
  $('#pvKicker').textContent = type ? `Your ${TYPES[type].label.toLowerCase()}` : 'What you are starting'
  $('#payhead').textContent = pool ? 'Pay the create fee and the seed' : 'Pay the create fee'
}

// ---------- preview ----------

/** Mirrors the server's curve derivation. Shown before the fee is paid, never instead of it. */
function curveNumbers() {
  const d = info.curveDefaults
  const num = (id, fallback) => {
    const raw = $(id).value.trim()
    return raw === '' ? fallback : BigInt(raw)
  }
  const basePrice = num('#basePrice', BigInt(d.basePrice))
  const slope = num('#slope', BigInt(d.slope))
  const reserveAt = (n) => n * basePrice + slope * ((n * (n - 1n)) / 2n)
  // graduateAt: the first unit whose curve reserve reaches the graduation reserve.
  const target = BigInt(info.graduationReserveAtomic ?? reserveAt(BigInt(d.graduateAt)))
  if (basePrice <= 0n && slope <= 0n) throw new Error('a curve whose units are free can never move to its trading pool')
  let hi = 1n
  while (reserveAt(hi) < target) hi *= 2n
  let lo = 1n
  while (lo < hi) {
    const mid = (lo + hi) / 2n
    if (reserveAt(mid) >= target) hi = mid
    else lo = mid + 1n
  }
  const graduateAt = lo
  const reserve = reserveAt(graduateAt)
  const top = basePrice + slope * (graduateAt - 1n)
  // Empty supply: the seamless one, held-back units rounded up.
  const supply = num('#supply', graduateAt + (top > 0n ? (reserve + top - 1n) / top : 1n))
  if (graduateAt >= supply) throw new Error(`this curve reaches its trading-pool amount at unit ${graduateAt}; the supply must be larger than that`)
  if (supply <= 0n) throw new Error('supply must be positive')
  const poolUnits = supply - graduateAt
  return {
    supply,
    graduateAt,
    basePrice,
    slope,
    topUnit: basePrice + slope * (graduateAt - 1n),
    reserve,
    poolUnits,
    poolUnitPrice: reserve / poolUnits,
  }
}

function renderPreview() {
  preview.replaceChildren()
  let n
  try {
    n = curveNumbers()
  } catch (err) {
    preview.append(el('p', { class: 'status status-bad', text: err.message }))
    return
  }
  const min = BigInt(info.minBuyAtomic)
  if (!type) {
    preview.append(el('p', { class: 'muted', text: 'Pick a crowdfund, a fair launch or a pool launch on the left. This card then shows exactly what you are about to start.' }))
    return
  }
  if (chosen.venue === 'pool') {
    renderPoolPreview(n, min)
    return
  }
  if (chosen.settlement === 'escrow') {
    renderFundPreview(n, min)
    return
  }
  const per = tokens(1n, info.tokensPerUnit)
  const rows = [
    ['Starting price', `${xmr(n.basePrice)} XMR per ${per} units`],
    ['Moves to a trading pool at', `${xmr(n.reserve, { digits: 2 })} XMR`],
    ['Smallest buy', `${xmr(min)} XMR`],
  ]
  preview.append(
    el('h2', { style: 'margin-top:0', text: 'What happens' }),
    el('p', { class: 'muted', text: 'The price rises a little with every buy. Once enough XMR is in, it moves to a trading pool on its own.' }),
    kv(rows),
    el(
      'details',
      { class: 'xp-learn' },
      el('summary', { text: 'Learn more: the exact numbers' }),
      kv([
        ['Units in total', tokens(n.supply, info.tokensPerUnit)],
        ['Units sold before the pool', tokens(n.graduateAt, info.tokensPerUnit)],
        ['Last price before the pool', `${xmr(n.topUnit)} XMR per ${per} units`],
        ['Units kept for the pool', tokens(n.poolUnits, info.tokensPerUnit)],
        ['Price when the pool opens', `${xmr(n.poolUnitPrice)} XMR per ${per} units`],
      ]),
    ),
    ...extraRows(),
  )
  if (n.topUnit > min || n.poolUnitPrice > min) {
    preview.append(
      el('p', {
        class: 'status status-bad',
        text: `A unit would end up costing more than the ${xmr(min)} XMR minimum buy, so late buyers could not buy a whole unit. The server will reject this. Lower the slope, or raise the supply.`,
      }),
    )
  } else if (n.poolUnitPrice > n.topUnit) {
    preview.append(
      el('p', {
        class: 'status status-bad',
        text: 'The pool would open above the price the last curve buyer paid. The server will reject this. Hold back more supply, or leave the supply empty.',
      }),
    )
  }
}

/** A crowdfund is described by its goal, its deadline and its refund promise. */
function renderFundPreview(n, min) {
  let goal = null
  let problem = ''
  try {
    goal = goalFromInput(n)
  } catch (err) {
    problem = err.message
  }
  let blocks = null
  try {
    blocks = deadlineFromInput()
  } catch (err) {
    problem = problem || err.message
  }
  const rows = [
    ['Goal', goal ? `${xmr(goal.atomic)} XMR` : 'set a goal to see this'],
    ['Deadline', blocks === null ? 'set the days to see this' : `${blocksAsTime(blocks)} after it goes live`],
    ['Goal missed', 'every backer refunded'],
    ['Goal reached', 'trading opens, the XMR backs the units'],
    ['Smallest backing', `${xmr(min)} XMR`],
  ]
  preview.append(el('h2', { style: 'margin-top:0', text: 'What this crowdfund does' }), kv(rows), ...extraRows())
  if (problem && $('#goalXmr').value.trim() !== '') preview.append(el('p', { class: 'status status-bad', text: problem }))
  $('#goalhint').textContent = `Pick between ${xmr(curveCost(n, minGoalUnits(n)), { digits: 3 })} and ${xmr(n.reserve, { digits: 2 })} XMR. Backers get units of the coin for what they put in.`
}

/**
 * A pool launch never walks up the curve, so the curve rows would describe a
 * market that does not exist. They are replaced by what the pool actually
 * opens with.
 */
function renderPoolPreview(n, min) {
  let seed = null
  let seedError = ''
  try {
    seed = toAtomic($('#seed').value, 'seed amount')
  } catch (err) {
    seedError = err.message
  }
  const unknown = 'set a seed amount to see this'
  const openingPrice = seed !== null && seed > 0n ? seed / n.supply : null
  const per = tokens(1n, info.tokensPerUnit)
  const rows = [
    ['Your XMR in the pool', seed === null ? unknown : `${xmr(seed)} XMR`],
    ['Opening price', openingPrice === null ? unknown : `${xmr(openingPrice)} XMR per ${per} units`],
    ['Smallest buy', `${xmr(min)} XMR`],
  ]
  preview.append(
    el('h2', { style: 'margin-top:0', text: 'What happens' }),
    el('p', { class: 'muted', text: 'All the units sit in a trading pool from the start, against the XMR you put in. The price moves as people trade.' }),
    kv(rows),
    el(
      'details',
      { class: 'xp-learn' },
      el('summary', { text: 'Learn more: the exact numbers' }),
      kv([
        ['Units in total, all in the pool', tokens(n.supply, info.tokensPerUnit)],
        ['Smallest amount you can put in', `${xmr(minSeedAtomic())} XMR`],
      ]),
    ),
    ...extraRows(),
  )
  if (seedError) {
    preview.append(el('p', { class: 'status status-bad', text: seedError }))
  } else if (seed !== null && seed < minSeedAtomic()) {
    preview.append(
      el('p', {
        class: 'status status-bad',
        text: `A pool launch needs at least ${xmr(minSeedAtomic())} XMR of seed. The server will reject less.`,
      }),
    )
  } else if (openingPrice !== null && openingPrice > min) {
    preview.append(
      el('p', {
        class: 'status status-bad',
        text: `At that seed a single unit opens above the ${xmr(min)} XMR minimum buy, so nobody could buy a whole unit. Raise the supply, or lower the seed.`,
      }),
    )
  }
}

function kv(rows) {
  const dl = el('dl', { class: 'kv' })
  for (const [k, v] of rows) dl.append(el('dt', { text: k }), el('dd', { text: v }))
  return dl
}

/** The parts of the preview that depend on settlement and fill rather than venue. */
function extraRows() {
  const out = [...feeRows()]
  if (chosen.settlement === 'escrow') {
    out.push(
      el('p', {
        class: 'warnbox',
        text: 'Backers\u2019 money waits in escrow until the goal is hit. Miss the deadline and everyone is refunded.',
      }),
    )
  }
  if (chosen.fill === 'sealed') {
    out.push(el('p', { class: 'warnbox', text: 'Sealed bids: buys in each round fill together at one price. Every bid needs a price limit.' }))
  }
  return out
}

for (const id of ['#supply', '#basePrice', '#slope', '#seed', '#creatorPct', '#rewardsPct']) {
  $(id)?.addEventListener('input', () => {
    try {
      renderPreview()
    } catch {
      /* preview handles its own errors */
    }
  })
}

// ---------- submit ----------

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (!type) {
    setStatus(status, 'bad', 'Pick what you are starting first: a crowdfund, a fair launch or a pool launch.')
    return
  }
  const body = {
    name: $('#name').value,
    symbol: $('#symbol').value,
    curve: {
      supply: $('#supply').value.trim(),
      basePrice: $('#basePrice').value.trim(),
      slope: $('#slope').value.trim(),
    },
    modes: { ...chosen },
  }

  if (chosen.venue === 'pool' && chosen.settlement === 'escrow') {
    setStatus(status, 'bad', CLASH_NOTE)
    return
  }

  if (chosen.venue === 'pool') {
    let seed
    try {
      seed = toAtomic($('#seed').value, 'seed amount')
    } catch (err) {
      setStatus(status, 'bad', err.message)
      return
    }
    if (seed === null || seed < minSeedAtomic()) {
      setStatus(status, 'bad', `A pool launch needs a seed of at least ${xmr(minSeedAtomic())} XMR.`)
      return
    }
    body.seedAtomic = String(seed)
  }

  if (chosen.settlement === 'escrow') {
    try {
      const goal = goalFromInput(curveNumbers())
      body.escrow = { goalUnits: String(goal.units), deadlineBlocks: String(deadlineFromInput()) }
    } catch (err) {
      setStatus(status, 'bad', err.message)
      $('#goalXmr').focus()
      return
    }
  }

  // What backers read on its page. Empty fields are simply not sent.
  const identity = {}
  const tagline = $('#tagline').value.trim()
  const description = $('#description').value.trim()
  const who = $('#who').value.trim()
  let links
  try {
    links = projectLinks()
  } catch (err) {
    setStatus(status, 'bad', err.message)
    $(`#${err.field === 'website' ? 'website' : `link${err.field}`}`)?.focus()
    return
  }
  if (tagline) identity.tagline = tagline
  if (description) identity.description = description
  if (who) identity.creator = { label: who }
  if (art.logo) identity.logo = art.logo
  if (art.banner) identity.banner = art.banner
  if (Object.keys(links).length > 0) identity.links = links
  if (Object.keys(identity).length > 0) body.identity = identity

  if (chosen.fill === 'sealed') {
    const windowBlocks = $('#windowBlocks').value.trim()
    if (windowBlocks) body.sealed = { windowBlocks }
  }

  // A creator fee is paid only to the creator key published at launch, so
  // this browser's creator key goes into the identity with it.
  let fee
  try {
    fee = creatorFeeInput()
  } catch (err) {
    setStatus(status, 'bad', err.message)
    return
  }
  // Always sent explicitly: with no schedule the server applies the standard
  // 2%, so a creator who chose 0% must say so.
  body.fees = { totalBuyBps: Number(BigInt(info.fees.buyBps) + fee.creatorBps), splits: splitsFor(fee) }
  // The pool LP fee tier (only offered while the signed rules carry it).
  const tier = $('#lptier')
  if (tier && info.poolLpFee) body.fees.lpBaseFeeBps = Number(tier.value)
  if (fee.creatorBps > 0n) {
    try {
      const pubkey = await creatorPublicKey()
      body.identity = { ...identity, creator: { ...identity.creator, pubkey } }
    } catch (err) {
      setStatus(status, 'bad', `this browser cannot make a creator key, so it cannot set a creator\u2019s share: ${err.message}`)
      return
    }
  }

  setStatus(status, 'info', 'Starting…')
  submit.disabled = true
  $('#wizcreate').disabled = true
  try {
    const created = await api.createMarket(body)
    setStatus(status, 'good', `${TYPES[type].label} set up. It goes live when this payment confirms.`)
    showPayment(created)
  } catch (err) {
    setStatus(status, 'bad', err.message)
    $('#wizsay').textContent = 'That didn\u2019t work yet. Nothing was charged; the reason is just below.'
    submit.disabled = false
    $('#wizcreate').disabled = false
  }
})

/**
 * Launch from the in-app balance (BALANCE_LAUNCH, docs/balances.md): the
 * create fee (and a pool seed) and, if wanted, a first buy, paid in one step
 * with no wait. Shown when balances are on and max privacy mode is off; the
 * address below stays as the other way to pay.
 */
async function offerBalance(created, section) {
  if (!(await bal.balanceIsDefault())) return
  const due = BigInt(created.dueAtomic)
  const box = el('div', { class: 'xb-strip', 'data-mode': 'balance', id: 'balpay' })
  section.prepend(box)
  box.after(el('h3', { class: 'xb-or', text: 'Or pay from any Monero wallet' }))
  const sealedOrEscrow = created.modes.fill === 'sealed' || created.modes.settlement === 'escrow'
  const status = el('p', { class: 'status', hidden: true, 'aria-live': 'polite' })
  const firstId = 'firstbuy'
  const first = el('input', { id: firstId, inputmode: 'decimal', autocomplete: 'off', placeholder: '0 (optional)' })
  const go = el('button', { type: 'button', class: 'primary xb-go', text: 'Launch now from my balance' })
  const card = el('div', { class: 'xb-stripcard' })
  const costLine = el('p', { class: 'xb-stripline' })
  box.append(
    el('h3', { style: 'margin:0', text: 'Pay from your balance' }),
    costLine,
    sealedOrEscrow
      ? el('p', { class: 'muted xb-small', text: `${bal.instantReason({ fillMode: created.modes.fill, settlementMode: created.modes.settlement, outcome: '' })} You can still pay the create fee from your balance.` })
      : el('div', {}, el('label', { for: firstId, text: 'Also buy some yourself right away, in XMR' }), first, el('p', { class: 'muted xb-small', text: 'Optional. Bought from your balance in the same step, at the launch price.' })),
    go,
    status,
    card,
  )
  await bal.mountBalanceCard(card, { compact: true, heading: 'Your balance' })
  const paint = () => {
    const view = bal.lastBalance()
    if (!view) return
    let extra = 0n
    try {
      extra = bal.toAtomic(first.value, 'amount') ?? 0n
    } catch {
      extra = 0n
    }
    const need = due + extra
    const have = BigInt(view.balanceAtomic)
    costLine.textContent =
      (due === 0n ? 'Free for your key: no create fee.' : `This launch costs ${xmr(due)} XMR${BigInt(created.seedAtomic ?? 0) > 0n ? ` (${xmr(created.feeAtomic)} fee + ${xmr(created.seedAtomic)} pool seed)` : ' (the create fee)'}.`) +
      ` Your balance: ${xmr(have)} XMR.` +
      (have < need ? ` Add ${xmr(need - have)} XMR to your balance first (Deposit, below), or pay the address further down.` : ' It goes live the moment you press the button.')
    go.disabled = launched || have < need
    go.textContent = extra > 0n ? `Launch and buy ${xmr(extra)} XMR` : 'Launch now from my balance'
  }
  let launched = false
  first.addEventListener('input', paint)
  bal.onBalance(paint)
  paint()
  go.addEventListener('click', async () => {
    let extra = 0n
    try {
      extra = sealedOrEscrow ? 0n : (bal.toAtomic(first.value, 'amount') ?? 0n)
    } catch (err) {
      setStatus(status, 'bad', err.message)
      return
    }
    go.disabled = true
    setStatus(status, 'info', 'Launching from your balance…')
    try {
      let quote = null
      if (extra > 0n) {
        const q = await api.quoteBuy(created.assetId, extra).catch(() => null)
        if (q) quote = { spentAtomic: BigInt(q.spentAtomic), unitsOut: BigInt(q.unitsOut) }
      }
      const waiting = (await api.token(created.assetId)).status === 'awaiting_fee'
      if (!waiting && extra === 0n) {
        location.href = `/token.html?asset=${created.assetId}`
        return
      }
      const r = await bal.launchFromBalance({ assetId: created.assetId, payAtomic: waiting ? due : 0n, spendAtomic: extra, quote })
      launched = true
      go.disabled = true
      $('#payhead').textContent = 'It\u2019s live! Taking you to its page…'
      setStatus(status, 'good', `Live. ${r.paidAtomic && BigInt(r.paidAtomic) > 0n ? `${xmr(r.paidAtomic)} XMR paid from your balance.` : 'Nothing charged for the launch.'}${r.firstBuy ? ` You bought ${tokens(r.firstBuy.unitsOut, info.tokensPerUnit)} units for ${xmr(r.firstBuy.spentAtomic)} XMR.` : ''}`)
      setTimeout(() => {
        location.href = `/token.html?asset=${created.assetId}`
      }, 1500)
    } catch (err) {
      setStatus(status, 'bad', bal.plain(err))
      go.disabled = false
    }
  })
}

function showPayment(created) {
  const section = $('#payment')
  section.hidden = false
  offerBalance(created, section).catch(() => {})
  $('#payTo').textContent = created.payTo
  const due = BigInt(created.dueAtomic)
  const fee = BigInt(created.feeAtomic)
  const seed = BigInt(created.seedAtomic ?? 0)
  const uri = $('#uri')
  uri.href = created.uri
  uri.textContent = 'Open in a Monero wallet'
  $('#copy').addEventListener('click', (e) => copy(created.payTo, e.currentTarget))
  try {
    drawQr($('#qr'), created.uri)
  } catch {
    $('#qr').hidden = true
  }
  // The form is done with: the page is now only about paying.
  form.hidden = true
  $('.xp-pagetitle').hidden = true
  section.scrollIntoView({ block: 'start' })
  $('#paywhen').textContent = `It goes live once this payment confirms, in about ${Math.max(2, Number(info.confirmationsRequired ?? 10) * 2)} minutes.`
  $('#payhead').textContent = `Send ${xmr(due)} XMR to start it`

  $('#duenote').textContent =
    seed > 0n
      ? `${xmr(fee)} XMR is the create fee, which is not refunded. The other ${xmr(seed)} XMR goes into the pool as the XMR people trade against.`
      : 'This is the create fee. It is not refunded once it is live.'

  const rows = [
    ['Symbol', created.symbol],
    ['Venue', created.modes.venue],
    ['Settlement', created.modes.settlement],
    ['Fill', created.modes.fill],
    ['Create fee', `${xmr(fee)} XMR`],
  ]
  if (seed > 0n) {
    rows.push(['Seed into the pool', `${xmr(seed)} XMR`])
    rows.push(['Total to send now', `${xmr(due)} XMR`])
  }
  if (created.escrow) {
    let goalXmr = null
    try {
      goalXmr = curveCost(curveNumbers(), created.escrow.goalUnits)
    } catch {
      /* the units row below still says what the book recorded */
    }
    if (goalXmr !== null) rows.push(['Goal', `${xmr(goalXmr)} XMR`])
    rows.push(['Goal, as the book counts it', `${tokens(created.escrow.goalUnits, info.tokensPerUnit)} units sold`])
    rows.push(['Deadline', `${blocksAsTime(created.escrowDeadlineBlocks)} after it goes live (${created.escrowDeadlineBlocks} blocks)`])
  }
  if (Number(created.windowBlocks) > 0) {
    rows.push(['Bidding window', `${created.windowBlocks} blocks`])
  }
  if (created.fees) {
    rows.push(['Buy fee before the pool', pctOf(created.fees.curve.buyBps)])
    rows.push(['Pool buy and sell fee', pctOf(created.fees.pool.buyBps)])
    if (BigInt(created.fees.creatorBps) > 0n) rows.push(['Your creator\u2019s share', pctOf(created.fees.creatorBps)])
    rows.push(
      created.fees.lpFee
        ? ['LP fee on pool trades, kept for liquidity providers', `${pctOf(created.fees.lpFee.baseFeeBps)} base, at most ${pctOf(created.fees.lpFee.maxLpFeeBps)} after big price moves`]
        : ['Fee share for liquidity providers', 'none; pools are seeded by the team'],
    )
  }
  if (created.feeSentence) rows.push(['What buyers are told', created.feeSentence])
  rows.push(['Confirmations needed', String(info.confirmationsRequired)])
  rows.push(['Coin id', created.assetId])

  const meta = $('#paymeta')
  meta.replaceChildren()
  for (const [k, v] of rows) meta.append(el('dt', { text: k }), el('dd', { text: v }))

  $('#payexplains').replaceChildren(
    ...['venue', 'settlement', 'fill'].map((axis) =>
      el(
        'div',
        {},
        el('b', { text: `${axis} = ${created.modes[axis]}: ` }),
        created.explains[axis] ?? 'no description reported by this book',
      ),
    ),
  )

  if (info.simulated) {
    $('#simbox').hidden = false
    $('#simpay').addEventListener('click', async (event) => {
      // Captured before the first await: currentTarget is null once the event
      // has finished dispatching, which an async handler always outlives.
      const btn = event.currentTarget
      btn.disabled = true
      try {
        await api.simPay(created.feeAddrIndex, created.dueAtomic)
        setStatus($('#paystatus'), 'info', 'Simulated payment sent. Waiting for the watcher…')
      } catch (err) {
        setStatus($('#paystatus'), 'bad', err.message)
        btn.disabled = false
      }
    })
  }

  const poll = setInterval(async () => {
    try {
      const market = await api.token(created.assetId)
      if (market.status === 'active') {
        clearInterval(poll)
        $('#payhead').textContent = 'It\u2019s live! Taking you to its page…'
        setStatus($('#paystatus'), 'good', 'Payment confirmed. It is live.')
        setTimeout(() => {
          location.href = `/token.html?asset=${created.assetId}`
        }, 1200)
      } else {
        // feePayment shows a payment from the mempool on, in words that say
        // it is not final; the market activates only at full confirmations.
        const fp = market.feePayment
        const seen = BigInt(fp?.seenAtomic ?? 0)
        setStatus(
          $('#paystatus'),
          fp?.seenDropped && seen === 0n ? 'warn' : 'info',
          fp?.progress
            ? `${fp.progress} Due: ${xmr(due)} XMR.`
            : `Waiting for ${xmr(due)} XMR and ${info.confirmationsRequired} confirmations…`,
        )
        placeMeter($('#paystatus'), Number(fp?.confirmations ?? 0), seen > 0n ? Number(fp?.confirmationsRequired ?? info.confirmationsRequired) : 0)
      }
    } catch (err) {
      setStatus($('#paystatus'), 'bad', err.message)
    }
  }, 4000)
}

await health()
