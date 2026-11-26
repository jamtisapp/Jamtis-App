// Does the held-back supply actually make graduation seamless?
//
// `config.js` derives 101,000 held-back units from `smoothSupplyFor()` and
// `validateCurve` refuses anything that would jump more than 5%. Both of those
// are predictions made from the curve formula. This experiment checks the
// prediction against what buyers were CHARGED either side of the seam, using
// the fills the book recorded, and records which configurations the engine
// refuses outright.
//
// Measured (engine): predicted jump, realised jump from consecutive fills,
// creation refusals and their exact wording.
// Assumed (model): nothing that affects the seam. Buyers only decide when to
// cross it.

import { graduationJump, smoothSupplyFor, validateCurve } from '../../server/curve.js'
import { CURVE_DEFAULTS } from '../../server/config.js'
import { runWorld } from '../lib/metrics.js'
import { bps, heading, table, writeArtifacts, writeCsv, xmr } from '../lib/report.js'

export const meta = {
  name: 'graduation',
  question: 'Is the price really continuous across graduation?',
  decides: 'CURVE_DEFAULTS.supply (currently 301000) and MAX_GRADUATION_JUMP_BPS',
}

const CANDIDATES = [250_000n, 280_000n, 295_000n, 301_000n, 310_000n, 350_000n, 400_000n]

export async function run({ seeds = 2, days = 6, agents = 140, quick = false }) {
  const ticks = Math.max(80, Math.round(days * 144))
  const base = {
    graduateAt: CURVE_DEFAULTS.graduateAt,
    basePrice: CURVE_DEFAULTS.basePrice,
    slope: CURVE_DEFAULTS.slope,
  }
  const smooth = smoothSupplyFor(base)
  const rows = []
  const raw = []

  for (const supply of CANDIDATES) {
    const curve = { ...base, supply }
    const predicted = graduationJump(curve)

    let accepted = true
    let refusal = ''
    try {
      validateCurve(curve)
    } catch (err) {
      accepted = false
      refusal = String(err.message ?? err)
    }

    if (!accepted) {
      rows.push({
        supply,
        heldBack: supply - base.graduateAt,
        predicted: bps(predicted?.jumpBps),
        marginal: 'refused at creation',
        realised: '-',
        graduated: '-',
        refusal,
      })
      raw.push({ supply, accepted, predictedJumpBps: predicted?.jumpBps ?? '', refusal })
      continue
    }

    const runs = []
    for (let seed = 1; seed <= seeds; seed++) {
      const result = await runWorld({
        label: `grad-${supply}-seed-${seed}`,
        seed,
        agents,
        // One block a tick: the seam is a single-block event, and sampling it
        // through a five-block tick would blur exactly the thing being measured.
        ticks: ticks * 5,
        blocksPerTick: 1,
        sampleEvery: quick ? 100 : 200,
        market: { name: 'Graduation', symbol: 'GRAD', curve },
      })
      runs.push(result)
      raw.push({
        supply,
        seed,
        accepted,
        predictedJumpBps: predicted?.jumpBps ?? '',
        marginalSeamJumpBps: result.engine.marginalSeamJumpBps ?? '',
        marginalSeamBeforeAtomic: result.engine.marginalSeamBeforeAtomic ?? '',
        marginalSeamAfterAtomic: result.engine.marginalSeamAfterAtomic ?? '',
        fillSeamJumpBps: result.engine.fillSeamJumpBps ?? '',
        lastCurvePriceAtomic: result.engine.lastCurvePriceAtomic ?? '',
        firstPoolPriceAtomic: result.engine.firstPoolPriceAtomic ?? '',
        graduated: result.engine.graduated,
        ticksToGraduate: result.engine.ticksToGraduate ?? '',
        reserveAtomic: result.engine.reserveAtomic,
        solvencyBreaches: result.engine.solvencyBreaches,
      })
    }

    const avgOf = (get) => {
      const values = runs.map(get).filter((v) => v !== null && v !== undefined)
      return values.length === 0
        ? null
        : values.reduce((s, v) => s + Number(v), 0) / values.length
    }

    // The seam is crossed by whatever fill happens to cross it, and that fill's
    // size is not fixed, so the realised marginal jump has a SPREAD even when
    // the predicted one is exactly zero. Reporting the mean alone would hide
    // the only interesting thing here.
    const spread = (get) => {
      const values = runs.map(get).filter((v) => v !== null && v !== undefined).map(Number)
      if (values.length === 0) return '-'
      const lo = Math.min(...values) / 100
      const hi = Math.max(...values) / 100
      return values.length === 1 ? `${lo}%` : `${lo}% to ${hi}%`
    }

    rows.push({
      supply,
      heldBack: supply - base.graduateAt,
      predicted: bps(predicted?.jumpBps),
      marginal: spread((r) => r.engine.marginalSeamJumpBps),
      realised: spread((r) => r.engine.fillSeamJumpBps),
      graduated: `${runs.filter((r) => r.engine.graduated).length}/${runs.length}`,
      refusal: '',
    })
  }

  console.log(heading('Graduation seam'))
  console.log(
    table(rows, [
      { label: 'supply', value: (r) => String(r.supply) },
      { label: 'held back', value: (r) => String(r.heldBack) },
      { label: 'predicted jump', value: (r) => r.predicted },
      { label: 'measured, one unit', value: (r) => r.marginal },
      { label: 'measured, fill average', value: (r) => r.realised },
      { label: 'graduated', value: (r) => r.graduated },
    ]),
  )
  const refused = rows.filter((r) => r.refusal)
  if (refused.length > 0) {
    console.log('\nRefused at creation, with the engine\'s own wording:')
    for (const r of refused) console.log(`  supply ${r.supply}: ${r.refusal}`)
  }
  console.log(`
smoothSupplyFor() derives ${smooth} for this curve; the shipped default is
${CURVE_DEFAULTS.supply}.

"measured, one unit" is spotPrice() the block before graduation against
spotPrice() the block after, which is the same quantity graduationJump()
predicts. Both ends of the observed range are shown, and the range is the
finding: the formula makes the seam zero in the limit of one unit at a time, but
a real market crosses it with whatever buy happens to arrive, and that buy sweeps
the last of the curve and opens the pool in the same fill. The seam is therefore
smooth in expectation and a few percent either way in practice — which is a
different claim from "invisible", and the one a launch-day buyer will experience.

"measured, fill average" compares the last curve fill's average price with the
first pool fill's average price. It is systematically the larger number and that
is arithmetic, not a defect: a fill that sweeps the last units off the curve
averages BELOW the curve's final price, and the pool's first fill averages ABOVE
its opening price. It is reported because it is what lands on two adjacent
receipts, and a buyer comparing receipts will see it.

engine: every column. model: nothing — the seam does not care who crosses it.`)

  return {
    artifacts: [
      writeArtifacts('graduation', { meta, smoothSupply: String(smooth), rows: rows.map((r) => ({ ...r, supply: String(r.supply), heldBack: String(r.heldBack) })), raw }),
      writeCsv('graduation', raw),
    ].filter(Boolean),
  }
}

export const unusedXmr = xmr
