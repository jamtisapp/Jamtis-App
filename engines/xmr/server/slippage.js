// Every trade carries a price limit (docs/slippage.md, tasks/slippage-required.md).
//
// A buy names the most it will pay per unit, a sell the least it will take,
// a swap the fewest units it will accept, a liquidity add the fewest shares,
// a withdrawal the least that comes back. A value of 0 in any of those fields
// used to mean "no limit": a buyer whose deposit confirmed twenty minutes
// later filled at whatever the price had become. The book now refuses such
// an op before it does anything else, on every network and in every market
// mode (curve, pool, sealed), for every opcode below.
//
// The book checks only that a limit EXISTS. How tight it is stays the
// signer's choice; the web app and the tools derive it from a fresh quote and
// the user's slippage setting (shared/slippage.js).
//
// TRADE_LIMITS and NOT_TRADES together must name every opcode in
// shared/ops-codec.js: test/slippage-inventory.test.mjs fails the build when a
// new opcode is in neither, so a new buy or sell cannot ship without its limit.

import { OPCODE } from '../shared/ops-codec.js'

/** Published in the signed rules as trading.priceLimitRequired = 'on'. Not
 *  configurable: switching it off is a code change, shows in the rules diff
 *  as a risky change with notice, and is never allowed on mainnet. */
export const PRICE_LIMIT_REQUIRED = true

const pos = (v) => {
  try {
    return BigInt(v ?? 0n) > 0n
  } catch {
    return false
  }
}

/**
 * opcode -> { what, needs, problem(fields) }. `problem` is '' when the op
 * carries its limit, otherwise the reason it is refused, in plain words.
 */
export const TRADE_LIMITS = Object.freeze({
  [OPCODE.TERMINAL_ORDER]: {
    what: 'resting terminal execution authorization',
    needs: ['triggerPriceAtomic'],
    problem: (f) => pos(f.triggerPriceAtomic) ? '' : 'a terminal order must sign a positive trigger price; its hashed inner balance execution must also carry the required maximum price or minimum net proceeds',
  },
  [OPCODE.ORDER]: {
    what: 'buy',
    needs: ['maxPricePerUnit'],
    problem: (f) =>
      pos(f.maxPricePerUnit)
        ? ''
        : 'a buy must carry a price limit: set maxPricePerUnit, the most you will pay per unit (your quote plus your slippage). ' +
          'An order without one (0) is refused, so a price that moves before your deposit confirms can never fill you at any price.',
  },
  [OPCODE.EXIT]: {
    what: 'sell',
    needs: ['minProceeds'],
    problem: (f) =>
      pos(f.minProceeds)
        ? ''
        : 'a sell must carry a floor: set minProceeds, the least XMR you will take (your quote minus your slippage). A sell without one (0) is refused.',
  },
  [OPCODE.LP_ADD]: {
    what: 'liquidity deposit',
    needs: ['minShares'],
    problem: (f) =>
      pos(f.minShares)
        ? ''
        : 'a liquidity deposit must carry a floor: set minShares, the fewest pool shares you will accept (your quote minus your slippage). A deposit without one (0) is refused.',
  },
  [OPCODE.LP_REMOVE]: {
    what: 'liquidity withdrawal',
    needs: ['minAtomic', 'minUnits (unless zapOut)'],
    problem: (f) =>
      !pos(f.minAtomic)
        ? 'a liquidity withdrawal must carry a floor: set minAtomic, the least XMR you will take back. A withdrawal without one (0) is refused.'
        : !f.zapOut && !pos(f.minUnits)
          ? 'a liquidity withdrawal that returns units must carry a floor for them: set minUnits, the fewest units you will take back. A withdrawal without one (0) is refused.'
          : '',
  },
  [OPCODE.ROUTE_ORDER]: {
    what: 'route buy',
    needs: ['minUnitsOut'],
    problem: (f) =>
      pos(f.minUnitsOut)
        ? ''
        : 'a route order must carry a limit: set minUnitsOut, the fewest units of the last coin you will accept. A route order without one (0) is refused.',
  },
  [OPCODE.PAIR_SWAP]: {
    what: 'swap',
    needs: ['minUnitsOut'],
    problem: (f) =>
      pos(f.minUnitsOut)
        ? ''
        : 'a swap must carry a limit: set minUnitsOut, the fewest units you will accept. A swap without one (0) is refused.',
  },
  [OPCODE.PAIR_LP_ADD]: {
    what: 'pair liquidity deposit',
    needs: ['minShares'],
    problem: (f) =>
      pos(f.minShares)
        ? ''
        : 'a pair liquidity deposit must carry a floor: set minShares, the fewest pool shares you will accept. A deposit without one (0) is refused.',
  },
  [OPCODE.PAIR_LP_REMOVE]: {
    what: 'pair liquidity withdrawal',
    needs: ['minUnitsA', 'minUnitsB'],
    problem: (f) =>
      pos(f.minUnitsA) && pos(f.minUnitsB)
        ? ''
        : 'a pair liquidity withdrawal must carry a floor for each coin: set minUnitsA and minUnitsB. A withdrawal without them (0) is refused.',
  },
  [OPCODE.CHAR_MINT]: {
    what: 'character mint',
    needs: ['maxPrice'],
    problem: (f) => (pos(f.maxPrice) ? '' : 'a character mint must carry a price limit: set maxPrice. A mint without one (0) is refused.'),
  },
  [OPCODE.CHAR_BUY]: {
    what: 'character buy',
    needs: ['maxPrice'],
    problem: (f) => (pos(f.maxPrice) ? '' : 'a character buy must carry a price limit: set maxPrice. A buy without one (0) is refused.'),
  },
  // In-app balance trades (docs/balances.md), when the codec has them.
  ...(OPCODE.BALANCE_BUY === undefined
    ? {}
    : {
        [OPCODE.BALANCE_BUY]: {
          what: 'balance buy',
          needs: ['maxPricePerUnit'],
          problem: (f) =>
            pos(f.maxPricePerUnit)
              ? ''
              : 'a balance buy must carry a price limit: set maxPricePerUnit, the most you will pay per unit. A buy without one (0) is refused.',
        },
      }),
  ...(OPCODE.BALANCE_SELL === undefined
    ? {}
    : {
        [OPCODE.BALANCE_SELL]: {
          what: 'balance sell',
          needs: ['minProceeds'],
          problem: (f) =>
            pos(f.minProceeds)
              ? ''
              : 'a balance sell must carry a floor: set minProceeds, the least XMR you will take. A sell without one (0) is refused.',
        },
      }),
  // A launch from a balance trades only through its optional first buy; the
  // create fee is a fixed amount the op names exactly (payAtomic).
  ...(OPCODE.BALANCE_LAUNCH === undefined
    ? {}
    : {
        [OPCODE.BALANCE_LAUNCH]: {
          what: 'launch from a balance',
          needs: ['maxPricePerUnit'],
          problem: (f) =>
            (f.spendAtomic !== undefined && !pos(f.spendAtomic)) || pos(f.maxPricePerUnit)
              ? ''
              : 'a first buy from a balance must carry a price limit: set maxPricePerUnit, the most you will pay per unit. A first buy without one (0) is refused.',
        },
      }),
})

/**
 * Opcodes that move value without trading at a market price, and why no
 * limit applies. Every opcode must be here or in TRADE_LIMITS.
 */
export const NOT_TRADES = Object.freeze({
  [OPCODE.CLAIM]: 'claims dividends already owed; minProceeds is a dust floor, not a price',
  [OPCODE.CREATOR_CLAIM]: 'claims creator fees already owed',
  [OPCODE.CREATOR_TRANSFER_OFFER]: 'hands over a role; moves no money',
  [OPCODE.CREATOR_TRANSFER_ACCEPT]: 'hands over a role; moves no money',
  [OPCODE.CREATOR_TRANSFER_CANCEL]: 'hands over a role; moves no money',
  [OPCODE.REFERRAL_BIND]: 'binds a referrer; moves no money',
  [OPCODE.REFERRAL_CLAIM]: 'claims referral fees already owed',
  [OPCODE.CHAR_COLLECTION]: 'creates a collection; the price is the creator\'s own',
  [OPCODE.CHAR_LIST]: 'lists a character at a fixed price the seller signs; the buyer\'s CHAR_BUY carries the limit',
  [OPCODE.CHAR_DELIST]: 'withdraws a listing; moves no money',
  [OPCODE.CHAR_REWARD_CLAIM]: 'claims collector rewards already owed',
  [OPCODE.CHAR_CREATOR_CLAIM]: 'claims creator royalties already owed',
  [OPCODE.LINKS_UPDATE]: 'replaces project links; moves no money',
  [OPCODE.TERMINAL_CANCEL]: 'revokes a resting authorization; moves no money',
  ...(OPCODE.AUTOCOMPOUND_SET === undefined ? {} : { [OPCODE.AUTOCOMPOUND_SET]: 'sets the auto-compound share of a position; nothing is bought or sold at a price' }),
  ...(OPCODE.BALANCE_DEPOSIT === undefined ? {} : { [OPCODE.BALANCE_DEPOSIT]: 'credits XMR to an in-app balance at face value; no price' }),
  ...(OPCODE.BALANCE_WITHDRAW === undefined ? {} : { [OPCODE.BALANCE_WITHDRAW]: 'pays an in-app balance out at face value; minPayout is a fee floor, not a price' }),
  ...(OPCODE.TRANSFER === undefined ? {} : { [OPCODE.TRANSFER]: 'moves XMR, a note, a position or a character between keys; nothing is bought or sold at a price' }),
})

/** '' when `parsed` (verifyOp's output) carries every limit it must, else why not. */
export function priceLimitProblem(parsed) {
  if (!PRICE_LIMIT_REQUIRED) return ''
  const rule = TRADE_LIMITS[parsed?.opcode]
  return rule ? rule.problem(parsed.fields ?? {}) : ''
}

/** Throw (the caller turns it into a 400) when a trade op has no limit. */
export function assertPriceLimit(parsed) {
  const problem = priceLimitProblem(parsed)
  if (problem) throw new Error(problem)
  return parsed
}
