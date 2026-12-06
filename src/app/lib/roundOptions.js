// src/app/lib/roundOptions.js
//
// Round numbers for the round-picker dropdowns. Some seasons start with an
// Opening Round (round 0), some don't (2027 starts at Round 1), so the pickers
// can't hardcode a list that begins at 0.
//
// Pure and client-safe. "Fixtures not loaded yet" (null / empty) deliberately
// keeps the historical 0-based list so nothing changes while a page is loading.

import { hasOpeningRound } from './season';

// The first round a picker should offer: 0 when the season has an Opening
// Round or the fixtures aren't known yet, otherwise 1.
export function firstRoundNumber(fixtures) {
  if (!Array.isArray(fixtures) || fixtures.length === 0) return 0;
  return hasOpeningRound(fixtures) ? 0 : 1;
}

// The round numbers to list: firstRoundNumber(fixtures) .. count - 1.
// `count` is each picker's existing `Array(count)` size, so the upper bound is
// unchanged (count: 25 -> last option is round 24).
export function roundOptions(fixtures, { count = 25 } = {}) {
  const first = firstRoundNumber(fixtures);
  const out = [];
  for (let r = first; r < count; r++) out.push(r);
  return out;
}
