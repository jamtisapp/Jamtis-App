// Adapter for the vendored chat panel (../js/chat.js imports emojiSetFor and
// levelFromXp from here). The code below is the shared XP module's level and
// emoji functions, copied as is (only these exports). Appearance only: nothing
// here has a price, a balance or a claim. See ../NOTICE.md.

// Cumulative XP for level L is 25 * L * (L - 1): 0, 50, 150, 300, 500, 750...
export function xpForLevel(level) {
  return 25 * level * (level - 1);
}

export function levelFromXp(total) {
  if (!(total > 0)) return 1;
  // Solved from the cumulative formula then corrected: float error at an exact
  // boundary would otherwise show someone 499 XP from a level they already have.
  let level = Math.floor((1 + Math.sqrt(1 + (4 * total) / 25)) / 2);
  while (xpForLevel(level + 1) <= total) level++;
  while (level > 1 && xpForLevel(level) > total) level--;
  return level;
}

/** A purse of Monerochan emoji, sized by level. Purely decorative. */
export function emojiSetFor(level) {
  const size = Math.max(1, Math.min(8, Math.floor(level / 5) + 1));
  return MONEROCHAN_EMOJI.slice(0, size);
}

export const MONEROCHAN_EMOJI = Object.freeze([
  "🍊", "🧡", "✨", "🌙", "🔶", "🪙", "🛡️", "👑",
]);
