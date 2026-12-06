// src/app/lib/season.js
//
// THE one place that knows which season it is and what is different about it.
// Everything else (Next routes, client pages, root CLI scripts, GitHub
// workflows) reads the year from here, so rolling into a new season never
// means hunting hardcoded years through the codebase.
//
// CommonJS on purpose: the root CLI scripts `require` it, Next `import`s it via
// CJS interop (same arrangement as lockoutShared.js). Client-safe: no Node-only
// imports, so it can be bundled into client components.
//
// See SEASON_ROLLOVER.md for the full new-season checklist.

// First season with data in MongoDB — the lower bound of the "Past Seasons"
// browser and of any year a client is allowed to ask for.
const FIRST_SEASON = 2025;

// ── Per-season facts ─────────────────────────────────────────────────────────
// Nothing here is REQUIRED for a new season to work: a year with no entry gets
// its AFL compSeasonId discovered from the AFL API at runtime and a default
// Duzza Finals window. Add an entry to pin a value or override a default.
//
//   aflCompSeasonId    id of "<year> Toyota AFL Premiership" in the AFL API
//                      (https://aflapi.afl.com.au/afl/v2/competitions/1/compseasons).
//   duzzaFinalsWindow  [start, end] as "YYYY-MM-DD" (UTC midnight). While inside
//                      it, the app's landing page becomes the Duzza Finals
//                      interface. Start = the Tuesday after the main comp's
//                      Grand Final round (24); end = the Wednesday after the
//                      AFL Grand Final.
//   duzzaFinalsWeekHints  { <finals round>: 'Sep 3–5' } — dates shown on the
//                      /finals rules page before fixtures are confirmed. Purely
//                      cosmetic; a week with no hint shows "TBC".
const SEASONS = {
  2025: { aflCompSeasonId: 73 },
  2026: {
    aflCompSeasonId: 85,
    duzzaFinalsWindow: ['2026-08-25', '2026-09-30'], // GF 26 Sep
    duzzaFinalsWeekHints: { 26: 'Sep 3–5', 29: 'Sep 26' },
  },
  // 2027 has NO Opening Round (season starts at Round 1, 17 Mar) and runs a week
  // later than 2026. Window estimated from the placeholder finals dates (AFL GF
  // expected Sat 2 Oct) — `npm run season:check` warns if the real dates, once
  // released, fall outside it.
  2027: { aflCompSeasonId: 102, duzzaFinalsWindow: ['2027-08-31', '2027-10-06'] },
};

// ── Which season is it? ──────────────────────────────────────────────────────
// The calendar year in MELBOURNE, not the machine's local zone: Vercel runs in
// UTC and browsers run wherever, and all of them must flip to the new season at
// the same instant (midnight 1 Jan, Melbourne time).
function calendarSeasonYear(now = new Date()) {
  try {
    const y = Number(
      new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Melbourne', year: 'numeric' }).format(now)
    );
    if (Number.isInteger(y)) return y;
  } catch { /* Intl/timezone data missing — fall through */ }
  return now.getFullYear();
}

function parseYear(raw) {
  const y = parseInt(raw, 10);
  return Number.isInteger(y) && y >= FIRST_SEASON && y <= 2100 ? y : null;
}

// Optional override, for holding the app on last season past New Year or
// rehearsing next season early:
//   node lockout-notify.js --dry-run --year=2027          (any root CLI script)
//   npm run season:check -- --year=2027                    (via npm: note the --)
//   SEASON_YEAR=2027 node lockout-notify.js --dry-run      (CLI / server / CI)
//   NEXT_PUBLIC_SEASON_YEAR=2027                           (Vercel: server + browser)
// Set NEXT_PUBLIC_SEASON_YEAR on Vercel rather than SEASON_YEAR alone, or the
// browser and the API will disagree about the season. Each variable is read
// with a literal `process.env.X` so Next can inline the public one.
// A --year that can't be used is an ERROR, never silently "this season": the
// scripts that take it write to `<year>_…` collections, and quietly running
// against the wrong season is the worst outcome.
function argvSeasonYear(argv) {
  const args = (argv || []).filter(a => typeof a === 'string');
  const arg = args.find(a => a === '--year' || a.startsWith('--year='));
  if (!arg) return null;
  const year = arg === '--year' ? null : parseYear(arg.slice('--year='.length));
  if (year === null) {
    throw new Error(`Bad season argument "${arg}" — use --year=YYYY (${FIRST_SEASON} or later), e.g. --year=${calendarSeasonYear() + 1}`);
  }
  return year;
}

// Only a CLI script's own arguments count (node <script> …); a `--year` in some
// other process's argv (next, jest) is not ours to interpret.
function cliArgv() {
  try {
    const argv = process.argv;
    const script = String(argv[1] || '');
    if (/[\\/]node_modules[\\/]/.test(script)) return null;
    return argv.slice(2);
  } catch { return null; } // no process (browser)
}

function envSeasonYear() {
  let pub = null;
  let priv = null;
  try { pub = process.env.NEXT_PUBLIC_SEASON_YEAR; } catch { /* no process */ }
  try { priv = process.env.SEASON_YEAR; } catch { /* no process */ }
  let fromArgv = null;
  try {
    fromArgv = argvSeasonYear(cliArgv());
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  return fromArgv ?? parseYear(pub) ?? parseYear(priv);
}

const CURRENT_YEAR = envSeasonYear() ?? calendarSeasonYear();
const PREVIOUS_YEAR = CURRENT_YEAR - 1;

// Seasons before the current one that have data, newest first.
function pastSeasons(currentYear = CURRENT_YEAR) {
  const out = [];
  for (let y = currentYear - 1; y >= FIRST_SEASON; y--) out.push(y);
  return out;
}

// A year a client may view: FIRST_SEASON..current.
function isViewableSeason(year, currentYear = CURRENT_YEAR) {
  return Number.isInteger(year) && year >= FIRST_SEASON && year <= currentYear;
}

// ── AFL API comp season id ───────────────────────────────────────────────────
const AFL_COMP_SEASONS_URL = 'https://aflapi.afl.com.au/afl/v2/competitions/1/compseasons?pageSize=100';
const discoveredCompSeasonIds = new Map(); // year -> id, filled by resolveAflCompSeasonId

// Synchronous lookup: the pinned id, else one already discovered this process.
// null when neither is known yet (call resolveAflCompSeasonId first).
function knownAflCompSeasonId(year = CURRENT_YEAR) {
  return SEASONS[year]?.aflCompSeasonId ?? discoveredCompSeasonIds.get(year) ?? null;
}

// Pick "<year> Toyota AFL Premiership" out of the compseasons payload.
function pickCompSeasonId(compSeasons, year) {
  const list = Array.isArray(compSeasons) ? compSeasons : [];
  const hit = list.find(c => new RegExp(`^${year}\\b.*Premiership`, 'i').test(c?.name || ''));
  return hit && Number.isInteger(hit.id) ? hit.id : null;
}

// Async lookup that never needs a code change for a new season: pinned id if
// there is one, otherwise ask the AFL API once and remember the answer.
async function resolveAflCompSeasonId(year = CURRENT_YEAR, { timeoutMs = 8000 } = {}) {
  const known = knownAflCompSeasonId(year);
  if (known !== null) return known;
  const res = await fetch(AFL_COMP_SEASONS_URL, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`AFL compseasons HTTP ${res.status}`);
  const data = await res.json();
  const id = pickCompSeasonId(data.compSeasons, year);
  if (id === null) {
    throw new Error(
      `No AFL comp season found for ${year} — add { aflCompSeasonId } for ${year} to SEASONS in src/app/lib/season.js`
    );
  }
  discoveredCompSeasonIds.set(year, id);
  return id;
}

// ── Duzza Finals landing-page window ─────────────────────────────────────────
function utcMidnight(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

// { start, end } in epoch ms. Seasons without a configured window get a
// deliberately generous default (25 Aug – 7 Oct) covering both an early and a
// late finals series.
function duzzaFinalsWindow(year = CURRENT_YEAR) {
  const cfg = SEASONS[year]?.duzzaFinalsWindow;
  if (cfg) return { start: utcMidnight(cfg[0]), end: utcMidnight(cfg[1]), isDefault: false };
  return { start: Date.UTC(year, 7, 25), end: Date.UTC(year, 9, 7), isDefault: true };
}

// Display-only date hints per finals round for the /finals rules page.
function duzzaFinalsWeekHints(year = CURRENT_YEAR) {
  return SEASONS[year]?.duzzaFinalsWeekHints || {};
}

// ── Fixture-derived season shape ─────────────────────────────────────────────
// Some seasons start with an Opening Round (round 0), some don't (2027).
function hasOpeningRound(fixtures) {
  return Array.isArray(fixtures) && fixtures.some(f => Number(f.RoundNumber) === 0);
}

module.exports = {
  FIRST_SEASON,
  SEASONS,
  CURRENT_YEAR,
  PREVIOUS_YEAR,
  calendarSeasonYear,
  envSeasonYear,
  argvSeasonYear,
  pastSeasons,
  isViewableSeason,
  AFL_COMP_SEASONS_URL,
  knownAflCompSeasonId,
  pickCompSeasonId,
  resolveAflCompSeasonId,
  duzzaFinalsWindow,
  duzzaFinalsWeekHints,
  hasOpeningRound,
};
