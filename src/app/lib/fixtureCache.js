// src/app/lib/fixtureCache.js
// Fixture source of truth: MongoDB {year}_fixtures collection.
// On first use, seeds from local JSON file.
// Scores are overlaid from the AFL API for started games and written back to MongoDB.

import { CURRENT_YEAR } from '@/app/lib/constants';
import { claimStamp, getShared, setShared } from '@/app/lib/sharedCache';
import { connectToDatabase } from '@/app/lib/mongodb';
import { refreshGameResultsForRound, refreshStaleConcludedStats } from '@/app/lib/refreshGameResults';
import path from 'path';
import fs from 'fs/promises';
import { getAFLToken, aflMatchesUrl, aflRoundOffset, isRealFixture } from '@/app/lib/lockoutShared';
import { hasOpeningRound } from '@/app/lib/season';

// Per-year cache
const fixtureCache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// Separate cache for round completion status (shorter TTL during live games)
const roundStatusCache = new Map();
const STATUS_CACHE_TTL = 2 * 60 * 1000; // 2 minutes
// A finished round stays finished, so the shared answer can be kept for as
// long as the season — nobody needs to ask the AFL API about it again.
const COMPLETE_LATCH_TTL = 180 * 24 * 60 * 60 * 1000; // ~a season
// How long one instance's score overlay stands in for everyone else's. Well
// inside the 5-minute per-instance fixture cache, so this only ever makes a
// cold instance's data fresher than it used to be, never staler.
const AFL_OVERLAY_SHARED_TTL = 60 * 1000;

// Hard wall-clock budget for the AFL score overlay as a whole (on top of the
// per-fetch timeouts) — belt-and-braces against the overlay taking longer than
// expected (e.g. many started rounds) and blocking fixture serving. Distinct
// error type so the caller can tell "timed out" apart from any other overlay
// failure and trip the circuit breaker specifically for that case.
const AFL_OVERLAY_BUDGET_MS = 4000;
class AflOverlayTimeoutError extends Error {}

// Race `promise` against a plain setTimeout, clearing the timer in every exit
// path so it can never keep the lambda alive past the real result landing.
function withTimeout(promise, ms, timeoutError) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(timeoutError), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Normalise team names for fuzzy matching between local file and AFL API.
// The AFL API switched to Indigenous-language names for several clubs in 2026
// (Walyalup, Yartapuulti, etc.); map those to the English equivalents first
// so the suffix-based replacements below produce a matching key.
function normaliseTeam(name = '') {
  let n = name.toLowerCase().replace(/\s+/g, '').replace(/-/g, '');
  // Indigenous name → English equivalent (pre-suffix-rewrite)
  const indigenous = {
    walyalup: 'fremantle',
    yartapuulti: 'portadelaide',
    kuwarna: 'adelaidecrows',
    euroyroke: 'stkilda',
    narrm: 'melbourne',
    waalitjmarawar: 'westcoasteagles',
  };
  if (indigenous[n]) n = indigenous[n];
  return n
    .replace('suns', 'goldcoast')
    .replace('giants', 'gws')
    .replace('swans', 'sydney')
    .replace('lions', 'brisbane')
    .replace('eagles', 'westcoast')
    .replace('bulldogs', 'westernbulldogs')
    .replace('kangaroos', 'northmelbourne');
}

// Normalised "home|away" key for a fixture (orientation-sensitive — a return
// fixture with home/away swapped is a different key and never collides).
export function matchupKey(f) {
  return `${normaliseTeam(f.HomeTeam)}|${normaliseTeam(f.AwayTeam)}`;
}

// The set of matchup keys (home|away) that appear in more than one round with
// the SAME orientation. These are the only fixtures at risk of cross-round
// score contamination: under the old matchup-only score key, the second
// occurrence of e.g. "Hawthorn v Western Bulldogs" (rounds 5 and 13 of 2026)
// would inherit the other round's result. We re-validate them against their
// own round on every refresh so a stale value can't linger.
export function recurringMatchupKeys(fixtures) {
  const rounds = new Map(); // matchup -> Set(roundNumbers)
  for (const f of fixtures) {
    if (f.RoundNumber < 1) continue;
    const k = matchupKey(f);
    if (!rounds.has(k)) rounds.set(k, new Set());
    rounds.get(k).add(f.RoundNumber);
  }
  const recurring = new Set();
  for (const [k, rs] of rounds) if (rs.size > 1) recurring.add(k);
  return recurring;
}

// ── Fixture date self-heal ──────────────────────────────────────────────────
// The fixture collection is seeded from a JSON snapshot taken at the start of
// the season, when the AFL had only published exact kickoff times for the early
// rounds. Later rounds carry PLACEHOLDER slots — every game of the round dumped
// on one day at 02:00/02:30/04:00Z. The score overlay above only ever patches
// SCORES, so when the AFL releases the real times nothing corrects the stored
// dates, and EVERY lockout in the app is computed from DateUtc. A placeholder
// that has drifted into the past locks team selection and tipping for a round
// that has not actually started yet.
//
// That is exactly what happened to 2026 Rounds 23 and 24 — the league's
// Preliminary Final and Grand Final. Both sat at their seeded placeholder
// (R23 all nine games at Mon 2026-08-10 02:00Z, real first bounce Fri 08-14
// 10:10Z), so from Monday lunchtime the whole league was locked out of entering
// finals teams and tips. refresh-fixtures.js fixes this, but it only runs from
// the local CLI notifier — the deployed app never healed itself. It does now.

const DATE_REFRESH_INTERVAL = 10 * 60 * 1000; // per year
const DATE_REFRESH_BUDGET_MS = 2500;
const MAX_DATE_REFRESH_ROUNDS = 6;
const lastDateRefresh = new Map(); // year -> timestamp

// A round is placeholder-shaped when 3+ of its games share one identical
// kickoff time. Real AFL rounds stagger every game, so this only ever fires on
// unreleased/seeded slots. Same heuristic the lockout notifier already uses.
export function placeholderRounds(fixtures) {
  const byRound = new Map(); // round -> Map(DateUtc -> count)
  for (const f of fixtures) {
    if (!byRound.has(f.RoundNumber)) byRound.set(f.RoundNumber, new Map());
    const times = byRound.get(f.RoundNumber);
    times.set(f.DateUtc, (times.get(f.DateUtc) || 0) + 1);
  }
  const flagged = new Set();
  for (const [round, times] of byRound) {
    for (const count of times.values()) {
      if (count >= 3) { flagged.add(round); break; }
    }
  }
  return flagged;
}

// Which rounds to re-check dates for. Deliberately does NOT trust stored dates
// to decide — the whole failure mode is a stored date that is wrong — so it
// works off scores (a played game has one) plus the placeholder shape:
//   • every placeholder-shaped round, wherever it sits; and
//   • the current round and the next few, anchored on the highest round that
//     has any recorded score rather than on any DateUtc.
// Bounded to MAX_DATE_REFRESH_ROUNDS so one page load can never fan out into a
// season's worth of AFL API calls.
export function roundsNeedingDateCheck(fixtures, maxRounds = MAX_DATE_REFRESH_ROUNDS) {
  const scored = fixtures.filter(f => f.HomeTeamScore !== null && f.AwayTeamScore !== null);
  const lastPlayed = scored.length > 0 ? Math.max(...scored.map(f => Number(f.RoundNumber))) : 0;

  const candidates = new Set(placeholderRounds(fixtures));
  for (const f of fixtures) {
    const r = Number(f.RoundNumber);
    if (r < lastPlayed || r > lastPlayed + 3) continue;
    if (f.HomeTeamScore === null || f.AwayTeamScore === null) candidates.add(r);
  }
  return [...candidates].sort((a, b) => a - b).slice(0, maxRounds);
}

// Overwrite DateUtc from authoritative AFL kickoff times. aflDates is keyed by
// `${round}|${homeNorm}|${awayNorm}` — the same round-namespaced key the score
// overlay uses, so a matchup that recurs across rounds can't cross-contaminate.
// Fixtures with no own-round API entry are left exactly as they are.
export function applyAflDates(fixtures, aflDates) {
  const changes = [];
  const result = fixtures.map(f => {
    const utc = aflDates[`${f.RoundNumber}|${matchupKey(f)}`];
    if (!utc || utc === f.DateUtc) return f;
    changes.push({ MatchNumber: f.MatchNumber, round: f.RoundNumber, from: f.DateUtc, to: utc });
    return { ...f, DateUtc: utc };
  });
  return { fixtures: result, changes };
}

// AFL "2026-08-14T10:10:00.000+0000" → stored format "2026-08-14 10:10:00Z".
// Matches refresh-fixtures.js exactly so the CLI and the app never disagree
// about formatting and flip the same fixture back and forth.
export function toFixtureDate(utcStartTime) {
  const iso = new Date(utcStartTime).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}Z`;
}

// Fetch authoritative kickoff times for `rounds` and return a date map keyed by
// `${localRound}|${homeNorm}|${awayNorm}`. Rounds are fetched in parallel so a
// slow round costs one timeout, not N stacked ones.
async function fetchAflDates(rounds, token, roundOffset) {
  const dates = {};
  const settled = await Promise.allSettled(
    rounds.map(async localRound => {
      const res = await fetch(
        aflMatchesUrl(localRound + roundOffset, 30),
        { headers: { 'x-media-mis-token': token }, signal: AbortSignal.timeout(3000) }
      );
      if (!res.ok) throw new Error(`AFL matches HTTP ${res.status}`);
      const data = await res.json();
      return { localRound, matches: data.matches || [] };
    })
  );

  let anySucceeded = false;
  for (const outcome of settled) {
    if (outcome.status === 'rejected') {
      console.warn(`AFL API dates failed: ${outcome.reason?.message}`);
      continue;
    }
    anySucceeded = true;
    const { localRound, matches } = outcome.value;
    for (const m of matches) {
      if (!m.utcStartTime) continue; // unscheduled finals placeholders have none
      // Prefer team.club.name (stable English) over team.name, which the AFL
      // rotates through Indigenous-language variants during themed rounds.
      const homeNorm = normaliseTeam(m.home?.team?.club?.name || m.home?.team?.name);
      const awayNorm = normaliseTeam(m.away?.team?.club?.name || m.away?.team?.name);
      if (!homeNorm || !awayNorm) continue;
      dates[`${localRound}|${homeNorm}|${awayNorm}`] = toFixtureDate(m.utcStartTime);
    }
  }
  if (anySucceeded) clearAflBreaker();
  return { dates, anySucceeded };
}

// Correct stale DateUtc values in `fixtures` and persist them. Returns the
// corrected array (the original, unchanged, on any failure — a bad date is
// better than no fixtures).
async function refreshFixtureDates(fixtures, year, collection) {
  const now = Date.now();
  const last = lastDateRefresh.get(year) || 0;
  if (now - last < DATE_REFRESH_INTERVAL) return fixtures;
  if (isAflBreakerOpen()) return fixtures;

  const rounds = roundsNeedingDateCheck(fixtures);
  if (rounds.length === 0) return fixtures;

  // Stamp before the work, not after: a failed pass must still wait out the
  // interval rather than retrying (and paying its timeouts) on every request.
  lastDateRefresh.set(year, now);

  try {
    const token = await getAflToken();
    let roundOffset;
    try {
      roundOffset = await getRoundOffset(token, hasOpeningRound(fixtures));
    } catch {
      roundOffset = 1;
    }

    const { dates, anySucceeded } = await withTimeout(
      fetchAflDates(rounds, token, roundOffset),
      DATE_REFRESH_BUDGET_MS,
      new AflOverlayTimeoutError(`AFL date refresh exceeded ${DATE_REFRESH_BUDGET_MS}ms budget`)
    );
    if (!anySucceeded) return fixtures;

    const { fixtures: updated, changes } = applyAflDates(fixtures, dates);
    if (changes.length === 0) return fixtures;

    await collection.bulkWrite(
      changes.map(c => ({
        updateOne: { filter: { MatchNumber: c.MatchNumber, year }, update: { $set: { DateUtc: c.to } } },
      })),
      { ordered: false }
    );
    for (const c of changes) {
      console.log(`Fixture date corrected: R${c.round} match ${c.MatchNumber}: ${c.from} → ${c.to}`);
    }
    console.log(`AFL API: corrected ${changes.length} stale fixture date(s) across round(s) ${rounds.join(', ')}`);
    return updated;
  } catch (err) {
    console.warn(`Fixture date refresh failed: ${err.message}`);
    if (err instanceof AflOverlayTimeoutError) tripAflBreaker('date refresh exceeded time budget');
    return fixtures;
  }
}

// Apply AFL API scores to fixtures authoritatively, per round. combinedScores
// is keyed by `${round}|${homeNorm}|${awayNorm}`. For every fixture we have
// own-round API data for:
//   • concluded with a score          → set that score
//   • not yet concluded (live/sched.) → ensure the fixture holds NO score; if
//     it currently does, that's cross-round contamination from the old
//     matchup-only key, so clear it back to null.
// Fixtures with no own-round API entry are left untouched. Returns the new
// fixtures array plus the set of MatchNumbers we had authoritative data for
// (the caller only writes those back) and the matched-key set for diagnostics.
export function applyAflScores(fixtures, combinedScores) {
  const matchedKeys = new Set();
  const evaluated = new Set();
  let updated = 0;
  const result = fixtures.map(f => {
    const key = `${f.RoundNumber}|${matchupKey(f)}`;
    const score = combinedScores[key];
    if (!score) return f; // no own-round API data — leave as-is
    matchedKeys.add(key);
    evaluated.add(f.MatchNumber);

    const hasScore = score.homeScore !== null && score.awayScore !== null;
    if (hasScore) {
      if (f.HomeTeamScore !== score.homeScore || f.AwayTeamScore !== score.awayScore) updated++;
      return { ...f, HomeTeamScore: score.homeScore, AwayTeamScore: score.awayScore };
    }

    // Own-round game has no score yet. Only clear a stored value when the API
    // positively reports the game as not concluded (guards against briefly
    // wiping a real score during an API hiccup where status is unknown).
    const notConcluded = score.status && score.status !== 'CONCLUDED';
    if (notConcluded && (f.HomeTeamScore !== null || f.AwayTeamScore !== null)) {
      updated++;
      return { ...f, HomeTeamScore: null, AwayTeamScore: null };
    }
    return f;
  });
  return { fixtures: result, matchedKeys, evaluated, updated };
}

// Short-lived AFL token + round-offset caches, shared across overlayAflScores
// and isRoundComplete so a single page load doesn't re-handshake the token or
// re-probe the offset multiple times. TTL is kept well under STATUS_CACHE_TTL so
// it can never lengthen the effective score-freshness window. Only SUCCESSFUL
// values are cached — a transient failure must never poison these.
const AFL_AUTH_TTL = 90 * 1000;
let cachedToken = null;
let cachedTokenAt = 0;
let cachedOffset = null;
let cachedOffsetAt = 0;

// Circuit breaker for the AFL API. The external aflapi.afl.com.au host can wedge
// (connections hang rather than error/timeout cleanly), and every per-round score
// fetch retrying that timeout in sequence is what turns a single request into a
// 15-20s block that trips Vercel's function timeout. Once we've seen a TOTAL
// failure — the token fetch failed, or every per-round fetch in an overlay pass
// failed — we skip all AFL API work for a cooldown window rather than paying the
// timeout again on the very next request. A PARTIAL success (some rounds landed)
// means the API is actually up, so it clears the latch instead of tripping it.
const AFL_BREAKER_COOLDOWN = 2 * 60 * 1000; // 2 minutes
let aflBreakerTrippedAt = 0;

function isAflBreakerOpen() {
  return aflBreakerTrippedAt > 0 && (Date.now() - aflBreakerTrippedAt) < AFL_BREAKER_COOLDOWN;
}

function tripAflBreaker(reason) {
  aflBreakerTrippedAt = Date.now();
  console.warn(`AFL API circuit breaker tripped (${reason}); skipping AFL API calls for ${AFL_BREAKER_COOLDOWN / 1000}s`);
}

function clearAflBreaker() {
  aflBreakerTrippedAt = 0;
}

async function getAflToken() {
  const now = Date.now();
  if (cachedToken && (now - cachedTokenAt) < AFL_AUTH_TTL) return cachedToken;
  try {
    const token = await getAFLToken(3000);
    cachedToken = token;
    cachedTokenAt = now;
    clearAflBreaker();
    return token;
  } catch (err) {
    cachedToken = null;
    cachedTokenAt = 0;
    tripAflBreaker(`token fetch: ${err.message}`);
    throw err;
  }
}

// Detect the AFL round offset (our round 0 = API round 0 or 1). Caches ONLY on a
// successful probe — never the failure default — so a cold-start hiccup can't
// pin a wrong offset for the TTL and blank everyone's scores. Throws on probe
// failure so the caller can fall back to offset=1 WITHOUT caching it.
//
// `localHasRoundZero` — whether OUR fixtures have an Opening Round. A season
// without one (2027) has no API round 0 either, and that emptiness is not an
// offset: local round N is API round N. No probe is made (or needed) then.
async function getRoundOffset(token, localHasRoundZero) {
  if (!localHasRoundZero) return 0;
  const now = Date.now();
  if (cachedOffset !== null && (now - cachedOffsetAt) < AFL_AUTH_TTL) return cachedOffset;
  const { matchCount } = await fetchAflApiScoresForRound(0, token); // may throw
  const offset = aflRoundOffset({ localHasRoundZero, apiRoundZeroMatchCount: matchCount });
  cachedOffset = offset;
  cachedOffsetAt = now;
  return offset;
}

// Fetch AFL API matches for a given API round number and return a score map
// keyed by normalised "homeTeam|awayTeam".
async function fetchAflApiScoresForRound(apiRound, token) {
  const res = await fetch(
    aflMatchesUrl(apiRound),
    { headers: { 'x-media-mis-token': token }, signal: AbortSignal.timeout(3000) }
  );
  if (!res.ok) throw new Error(`AFL matches HTTP ${res.status}`);
  const data = await res.json();
  const matches = data.matches || [];

  const scoreMap = {};
  for (const m of matches) {
    // Prefer team.club.name (stable English name) over team.name, which the
    // AFL API rotates through Indigenous-language equivalents (Walyalup,
    // Yartapuulti, etc.). Fall back to team.name if club is missing.
    const homeApiName = m.home?.team?.club?.name || m.home?.team?.name;
    const awayApiName = m.away?.team?.club?.name || m.away?.team?.name;
    const homeNorm = normaliseTeam(homeApiName);
    const awayNorm = normaliseTeam(awayApiName);
    if (!homeNorm || !awayNorm) continue;

    // Score can live at different paths depending on API version
    const homeScore =
      m.home?.score?.totalScore ??
      m.homeTeamScore?.totalScore ??
      m.home?.totalScore ??
      null;
    const awayScore =
      m.away?.score?.totalScore ??
      m.awayTeamScore?.totalScore ??
      m.away?.totalScore ??
      null;

    const status = m.status || '';
    scoreMap[`${homeNorm}|${awayNorm}`] = {
      homeScore: homeScore !== null ? Number(homeScore) : null,
      awayScore: awayScore !== null ? Number(awayScore) : null,
      status,
    };
  }
  // Completion is derived from the RAW match set (before the normalise-drop
  // above) so a name-mapping miss can't flip .every() to a false "complete".
  const complete = matches.length > 0 && matches.every(m => m.status === 'CONCLUDED');
  // A successful call proves the AFL API is reachable — clear any open breaker
  // immediately rather than waiting for the next overlay pass to notice.
  clearAflBreaker();
  return { scoreMap, matchCount: matches.length, complete };
}

// Overlay AFL API scores onto the local fixture array.
// The AFL API may use a different round offset (e.g. Opening Round = 1 not 0).
// We detect the offset by checking which API round returns matches that align
// with our local round 0 fixtures.
async function overlayAflScores(fixtures, year, roundsToFetch = null) {
  const now = Date.now();

  // Only fetch scores for the rounds that actually need them. By default that's
  // every started round, but callers pass the specific rounds with fixtures
  // missing a score — so a mid-season refresh hits one round's AFL endpoint, not
  // all ~15 started rounds (whose scores are already stored).
  const startedRounds = roundsToFetch && roundsToFetch.length > 0
    ? [...new Set(roundsToFetch.map(Number))]
    : [...new Set(
        fixtures
          .filter(f => new Date(f.DateUtc) <= now)
          .map(f => f.RoundNumber)
      )];

  // Every exit path must return the same shape the caller destructures —
  // fixtures unchanged, nothing live, nothing evaluated (so no write-back).
  const unchanged = { fixtures, liveRounds: new Set(), evaluated: new Set() };

  if (startedRounds.length === 0) return unchanged;

  // Circuit breaker: the AFL API host can wedge (connections hang with zero
  // bytes rather than erroring), and paying a 3s timeout per round on every
  // cache-miss request is what turns this into a 504. Once we've seen a total
  // failure, skip AFL work entirely for the cooldown and just serve fixtures
  // as-is — a later successful call (from here or elsewhere) clears the latch.
  if (isAflBreakerOpen()) return unchanged;

  let token;
  try {
    token = await getAflToken();
  } catch (err) {
    console.warn(`AFL API token failed: ${err.message}`);
    return unchanged;
  }

  // Detect round offset (shared cache); fall back to +1 without caching on a
  // transient probe failure.
  let roundOffset;
  try {
    roundOffset = await getRoundOffset(token, hasOpeningRound(fixtures));
  } catch {
    roundOffset = 1;
  }

  // Build a combined score map across all started rounds.
  // Keys are namespaced by local round (`${round}|home|away`) — NOT by team
  // matchup alone. The same fixture can recur in two rounds (e.g. Hawthorn v
  // Western Bulldogs plays in both round 5 and round 13 of 2026), and a bare
  // matchup key would let one round's result bleed onto the other round's
  // fixture (and get written back to MongoDB, permanently corrupting it).
  // Also track which local rounds have any LIVE matches — the AFL API
  // doesn't include a score field for LIVE matches (scores only appear once
  // status flips to CONCLUDED), so we can't rely on a "scores landed"
  // transition to trigger the player-stats refresh during a live game.
  // Fetch every round's scores IN PARALLEL rather than sequentially — with the
  // hung AFL API, a sequential `for...await` loop pays the full per-fetch
  // timeout for EACH round in series (5 started rounds × timeout = 15-20s,
  // easily blowing the Vercel function timeout). Promise.allSettled lets all
  // rounds race the same wall-clock window instead of stacking their timeouts.
  const combinedScores = {};
  const liveRounds = new Set();
  // Statuses learned here are worth sharing with the other instances, but the
  // writes are held until the loop is done so they go out in one pass.
  const statusesToShare = [];
  const settled = await Promise.allSettled(
    startedRounds.map(localRound =>
      fetchAflApiScoresForRound(localRound + roundOffset, token)
        .then(res => ({ localRound, ...res }))
    )
  );

  let anyRoundSucceeded = false;
  for (const outcome of settled) {
    if (outcome.status === 'rejected') {
      console.warn(`AFL API scores failed: ${outcome.reason?.message}`);
      continue;
    }
    anyRoundSucceeded = true;
    const { localRound, scoreMap, complete } = outcome.value;
    for (const [matchup, score] of Object.entries(scoreMap)) {
      combinedScores[`${localRound}|${matchup}`] = score;
    }
    if (Object.values(scoreMap).some(s => s.status === 'LIVE')) {
      liveRounds.add(localRound);
    }
    // Warm the completion cache from authoritative match statuses so
    // isRoundComplete (the SOLE gate for star/crab + summary tiles) doesn't
    // have to risk a separate, timeout-prone AFL call. Latch true — a round
    // never un-completes — so a later cross-round pass can't drop the award.
    // (roundStatusCache.set order across rounds doesn't matter — only the
    // never-un-complete latch above does.)
    const ck = `${year}-${localRound}`;
    const prior = roundStatusCache.get(ck);
    if (!(prior && prior.complete)) {
      statusesToShare.push({ round: localRound, complete });
      roundStatusCache.set(ck, { complete, timestamp: now });
    }
  }

  // Only trip the breaker when EVERY round in this pass failed — a partial
  // success means the AFL API is actually up (just maybe slow/flaky for one
  // round), so it would be wrong to blind ourselves to it for 2 minutes.
  if (!anyRoundSucceeded) {
    tripAflBreaker('all per-round score fetches failed');
  }

  // Apply scores to matching fixtures. The score key is namespaced by the
  // fixture's own round so a recurring matchup only ever picks up the score
  // from the round it actually belongs to — and a fixture left holding a stale
  // cross-round score gets cleared once we have its own round's status.
  const { fixtures: result, matchedKeys, evaluated, updated } = applyAflScores(fixtures, combinedScores);

  // Loud warning if AFL API returned scores we couldn't tie back to a fixture —
  // catches future team-name rotations (Indigenous rounds, rebrands) without us
  // noticing scores silently failing to land.
  const unmatchedApiKeys = Object.keys(combinedScores).filter(k => !matchedKeys.has(k));
  if (unmatchedApiKeys.length > 0) {
    console.warn(
      `AFL API: ${unmatchedApiKeys.length} match(es) had no fixture-side match. ` +
      `Unmatched keys: ${unmatchedApiKeys.join(', ')}. ` +
      `Check team.club.name in the AFL API response and the normaliseTeam mappings.`
    );
  }

  console.log(`AFL API: overlaid scores on ${updated}/${fixtures.length} fixtures`);

  // Share what this pass learned about round completion, corroborated against
  // the fixtures it just overlaid — NOT via getAflFixtures, which is the call
  // we're inside and whose cache isn't populated yet.
  await Promise.all(
    statusesToShare.map(({ round, complete }) =>
      rememberRoundStatus(year, round, `${year}-${round}`, complete, now, { fixtures: result })
    )
  );

  return { fixtures: result, liveRounds, evaluated };
}

export async function getAflFixtures(year = CURRENT_YEAR, { force = false } = {}) {
  const now = Date.now();
  const cached = fixtureCache.get(year);
  if (!force && cached && (now - cached.timestamp) < CACHE_TTL) {
    return cached.data;
  }

  // Everything below is the "fresh" path (MongoDB read + AFL overlay). If ANY
  // of it throws — most likely a MongoDB error, since the AFL overlay already
  // swallows its own failures internally — serve the last-good fixtures for
  // this year past their TTL instead of failing the request outright. Stale
  // fixtures beat a 504 or an uncaught error. Note this does NOT change the
  // TTL itself: a healthy fresh fetch still replaces the cache entry as usual.
  try {
    return await fetchFreshFixtures(year, now);
  } catch (err) {
    if (cached) {
      console.warn(
        `getAflFixtures(${year}): fresh fetch failed (${err.message}); ` +
        `serving stale cache from ${new Date(cached.timestamp).toISOString()}`
      );
      return cached.data;
    }
    throw err;
  }
}

async function fetchFreshFixtures(year, now) {
  const { db } = await connectToDatabase();
  const collection = db.collection(`${year}_fixtures`);

  // Seed MongoDB from local file if collection is empty
  let count = await collection.countDocuments();
  if (count === 0) {
    const fixturesPath = path.join(process.cwd(), 'public', `afl-${year}.json`);
    try {
      const raw = await fs.readFile(fixturesPath, 'utf8');
      // Placeholder finals rows ("1st" v "4th") stay out: left in, they sit
      // beside the real matchups the finals sync inserts and a finals round
      // never reads as fully scored.
      const seed = JSON.parse(raw).filter(isRealFixture).map(f => ({ ...f, year }));
      if (seed.length === 0) throw new Error('no usable fixtures in the file');
      await collection.insertMany(seed);
      console.log(`Seeded ${seed.length} fixtures for ${year} into MongoDB`);
    } catch (err) {
      throw new Error(`Failed to seed fixtures for ${year}: ${err.message}`);
    }
  }

  // Load all fixtures from MongoDB
  let fixtures = await collection.find({}, { projection: { _id: 0 } }).toArray();

  // For current year, refresh scores from AFL API for games that have started
  // but don't yet have both scores recorded.
  if (year === CURRENT_YEAR) {
    // Correct stale kickoff times BEFORE anything reads DateUtc. Every lockout
    // in the app is derived from it, and the seeded placeholders for unreleased
    // rounds can sit in the past and lock a round that hasn't started (see the
    // Round 23/24 finals lockout note above). Internally throttled and
    // time-budgeted; returns the fixtures untouched if the AFL API is unwell.
    fixtures = await refreshFixtureDates(fixtures, year, collection);

    // Re-validate a started fixture when it's missing a score OR when its
    // matchup recurs in another round — the latter can be holding a stale
    // cross-round result that must be checked against its own round and cleared.
    const recurring = recurringMatchupKeys(fixtures);
    const needsScore = fixtures.filter(f => {
      if (new Date(f.DateUtc) > now) return false;
      if (f.HomeTeamScore === null || f.AwayTeamScore === null) return true;
      return recurring.has(matchupKey(f));
    });

    // The overlay is the expensive, external part of this path, and it writes
    // whatever it learns back into Mongo — so once any instance has run it,
    // every other instance's plain Mongo read is already just as fresh. Claim
    // a shared stamp and let the losers skip straight to serving the stored
    // fixtures instead of each paying their own AFL round-trip on a cold start.
    const overlayDue = needsScore.length > 0
      ? await claimStamp(`afl-overlay:${year}`, AFL_OVERLAY_SHARED_TTL)
      : false;

    if (overlayDue) {
      try {
        // Only hit the AFL API for the rounds that actually need scoring.
        const roundsNeeded = [...new Set(needsScore.map(f => Number(f.RoundNumber)))];
        // Hard wall-clock budget on the overlay AS A WHOLE, on top of the
        // per-fetch timeouts inside it — if it's not done in time we fall through
        // to the catch below, which serves the un-overlaid `fixtures` unchanged
        // and skips the bulkWrite/refresh block entirely (nothing past this
        // point runs on the timeout path).
        const { fixtures: updated, liveRounds, evaluated } = await withTimeout(
          overlayAflScores(fixtures, year, roundsNeeded),
          AFL_OVERLAY_BUDGET_MS,
          new AflOverlayTimeoutError(`AFL overlay exceeded ${AFL_OVERLAY_BUDGET_MS}ms budget`)
        );
        // Write back any fixture whose score differs from what's stored — for
        // the fixtures we had authoritative own-round data for. This both lands
        // newly-acquired scores AND self-heals fixtures previously corrupted by
        // the old matchup-only key (e.g. a round-13 fixture left holding a
        // round-5 result): the round-namespaced lookup either overwrites it
        // with the right score or clears it to null until its real game plays.
        const ops = [];
        for (const f of updated) {
          if (!evaluated.has(f.MatchNumber)) continue;
          const orig = fixtures.find(o => o.MatchNumber === f.MatchNumber);
          if (!orig) continue;
          if (orig.HomeTeamScore !== f.HomeTeamScore || orig.AwayTeamScore !== f.AwayTeamScore) {
            ops.push({
              updateOne: {
                filter: { MatchNumber: f.MatchNumber, year },
                update: { $set: { HomeTeamScore: f.HomeTeamScore, AwayTeamScore: f.AwayTeamScore } },
              }
            });
          }
        }
        if (ops.length > 0) {
          await collection.bulkWrite(ops);
          console.log(`Wrote ${ops.length} new scores to MongoDB fixtures`);
        }

        // Kick off player-stats refresh whenever either (a) a fixture's final
        // scores newly land, or (b) any match in the round is currently LIVE.
        // The AFL API omits the score field on LIVE matches, so we can't gate
        // refreshes on "scores landed" alone — that would never fire mid-game
        // and leave live stats stuck empty. Throttled + fire-and-forget.
        if (year === CURRENT_YEAR) {
          const roundsFromOps = ops.map(op => {
            const matchNumber = op.updateOne.filter.MatchNumber;
            const f = updated.find(x => x.MatchNumber === matchNumber);
            return f?.RoundNumber;
          }).filter(r => r !== undefined && r !== null);
          const roundsToRefresh = new Set([...roundsFromOps, ...liveRounds]);
          for (const r of roundsToRefresh) {
            refreshGameResultsForRound(r).catch(() => {});
          }
        }
        fixtures = updated;
      } catch (err) {
        console.warn(`AFL API score refresh failed: ${err.message}`);
        if (err instanceof AflOverlayTimeoutError) {
          tripAflBreaker('overlay exceeded time budget');
        }
      }
    }

    // Stale-stats safety net — runs on every app open (this path is hit by the
    // results page the site lands on), scoped to the current round only. Unlike
    // the score-/live-triggered refresh above, this fires regardless of whether
    // a new score just landed, so a game that concluded with no subsequent
    // (un-throttled) page load still gets its FINAL stats pulled in. "Current
    // round" = the latest round with a game that has started, so it also covers
    // a round's final game once the whole round is done. Internally throttled to
    // 5 min/round; fire-and-forget so it never delays the page.
    const startedRoundNumbers = fixtures
      .filter(f => f.RoundNumber > 0 && new Date(f.DateUtc).getTime() <= now)
      .map(f => f.RoundNumber);
    if (startedRoundNumbers.length > 0) {
      const currentRound = Math.max(...startedRoundNumbers);
      refreshStaleConcludedStats(currentRound).catch(() => {});
    }
  }

  fixtureCache.set(year, { data: fixtures, timestamp: now });
  return fixtures;
}

/**
 * Check if all matches in a round are complete using the AFL API match status.
 * Returns true only when every match has status 'CONCLUDED'.
 * Cached for 2 minutes to avoid hammering the API during live rounds.
 */
export async function isRoundComplete(round, year = CURRENT_YEAR) {
  const cacheKey = `${year}-${round}`;
  const now = Date.now();
  const cached = roundStatusCache.get(cacheKey);
  if (cached && (now - cached.timestamp) < STATUS_CACHE_TTL) {
    return cached.complete;
  }

  // Nothing in this instance's memory — ask the shared layer before paying for
  // an answer. This is what stops two requests seconds apart disagreeing
  // because they landed on differently-warmed instances: whichever one computes
  // the answer, every instance then reads the same one. A latched `true` is
  // permanent (a round never un-completes), so it needs no freshness check.
  const sharedKey = sharedRoundStatusKey(year, round);
  const shared = await getShared(sharedKey);
  if (shared !== undefined) {
    roundStatusCache.set(cacheKey, { complete: shared, timestamp: now });
    return shared;
  }

  // The AFL API calls below are for the CURRENT comp season only. Asking them
  // about a past season's round would answer with this season's same-numbered
  // round (not played yet → "incomplete"), so a finished season is judged purely
  // on its own stored scores.
  if (year !== CURRENT_YEAR) {
    return roundCompleteFromFixtureData(round, year, cacheKey, now);
  }

  // Circuit breaker open — the AFL API is known-down for the cooldown window.
  // Skip straight to the fixture-data fallback instead of paying another
  // timeout on a host we already know is unreachable.
  if (isAflBreakerOpen()) {
    return roundCompleteFromFixtureData(round, year, cacheKey, now);
  }

  try {
    const token = await getAflToken();

    // Reuse the shared offset cache instead of re-probing round 0 every call.
    let offset = 0;
    const localHasRoundZero = hasOpeningRound(await getAflFixtures(year));
    try {
      offset = await getRoundOffset(token, localHasRoundZero);
    } catch {
      offset = 1;
    }
    const apiRound = round + offset;

    const res = await fetch(
      aflMatchesUrl(apiRound),
      { headers: { 'x-media-mis-token': token }, signal: AbortSignal.timeout(3000) }
    );
    const data = await res.json();
    const matches = data.matches || [];
    // A successful call proves the AFL API is reachable — clear any open breaker.
    clearAflBreaker();

    // Zero matches means the round mapping missed (the finals offset shifts),
    // NOT that the round is unfinished — fall back to the stored scores rather
    // than latching a round that's actually played as forever-incomplete.
    if (matches.length === 0) {
      return roundCompleteFromFixtureData(round, year, cacheKey, now);
    }

    const complete = matches.every(m => m.status === 'CONCLUDED');
    const statuses = [...new Set(matches.map(m => m.status))];
    console.log(`Round ${round} (API round ${apiRound}) statuses: ${statuses.join(', ')} → complete: ${complete}`);

    await rememberRoundStatus(year, round, cacheKey, complete, now);
    return complete;
  } catch (err) {
    console.error(`Failed to check round ${round} completion:`, err.message);
    return roundCompleteFromFixtureData(round, year, cacheKey, now);
  }
}

// Fallback used both when the AFL API call itself fails and when the circuit
// breaker is already open: derive round completion from whatever scores are
// currently stored in the (possibly stale) fixture data instead of the AFL API.
async function roundCompleteFromFixtureData(round, year, cacheKey, now) {
  try {
    const fixtures = await getAflFixtures(year);
    const complete = storedScoresComplete(fixtures, round);
    await rememberRoundStatus(year, round, cacheKey, complete, now, { fixtures });
    return complete;
  } catch {
    return false;
  }
}

// Does the stored fixture data agree that this round is done? Used as a second
// opinion before a completion is shared for the long term. A round with no
// fixtures in the list can't corroborate anything, so it answers false.
export function storedScoresComplete(fixtures, round) {
  const roundFixtures = (fixtures || []).filter(f => Number(f.RoundNumber) === Number(round));
  return roundFixtures.length > 0 && roundFixtures.every(
    f => f.HomeTeamScore !== null && f.AwayTeamScore !== null
  );
}

function sharedRoundStatusKey(year, round) {
  return `round-complete:${year}:${round}`;
}

// Records a round's completion for this instance AND for every other one. A
// `true` is latched permanently — a played round never un-plays — while a
// `false` only holds for the status TTL, so a round finishing is picked up
// promptly. Never overwrites a shared `true` with `false`: a partial or
// degraded AFL response must not un-complete a round other instances have
// already awarded.
async function rememberRoundStatus(year, round, cacheKey, complete, now, { fixtures = null } = {}) {
  roundStatusCache.set(cacheKey, { complete, timestamp: now });

  const key = sharedRoundStatusKey(year, round);

  if (!complete) {
    // Never un-complete a round other instances have already awarded.
    if ((await getShared(key)) === true) return;
    await setShared(key, false, STATUS_CACHE_TTL);
    return;
  }

  // `complete` comes from "every match the AFL API returned says CONCLUDED",
  // which a short response would satisfy dishonestly — and a shared latch makes
  // a false positive everyone's problem for the season, where an in-process one
  // used to fade in two minutes. So the stored scores get a vote: they have to
  // agree the round is fully played before the answer is latched. If they
  // don't, it's shared only for the usual couple of minutes, and asked again.
  const storedFixtures = fixtures ?? await getAflFixtures(year).catch(() => []);
  const corroborated = storedScoresComplete(storedFixtures, round);
  if (!corroborated) {
    console.warn(
      `Round ${round} (${year}) reported complete by the AFL API but stored scores disagree — not latching`
    );
  }
  await setShared(key, true, corroborated ? COMPLETE_LATCH_TTL : STATUS_CACHE_TTL);
}
