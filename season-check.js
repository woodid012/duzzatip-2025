#!/usr/bin/env node
/**
 * DuzzaTip — new-season readiness check 🦆
 *
 * Read-only. Walks everything a season needs and says, for each item, whether
 * it is ready and the exact command/click that fixes it if not. Run it any time
 * — before New Year to rehearse next season, or after to see what's left:
 *
 *   npm run season:check                    current season
 *   npm run season:check -- --year=2027     another season
 *   npm run season:check -- --offline       skip the AFL API checks
 *
 * MongoDB checks run when MONGODB_URI is set (.env.local); otherwise skipped.
 * Exit code is 1 if anything is a hard failure (✗), 0 otherwise.
 * The full checklist these checks follow is in SEASON_ROLLOVER.md.
 */

require("dotenv").config({ path: ".env.local" });

const fs = require("fs");
const path = require("path");
const season = require("./src/app/lib/season");
const { findTeamSlug, isRealFixture, aflTeamNameToSlug, getAFLToken, aflMatchesUrl } = require("./src/app/lib/lockoutShared");
const { teamByeRounds } = require("./src/app/lib/draftData");
const { STATIC_INJURIES_YEAR } = require("./src/app/lib/injuriesStatic");

const YEAR = season.CURRENT_YEAR;
const LAST_YEAR = YEAR - 1;
const OFFLINE = process.argv.includes("--offline");

// What the app's round logic assumes about a season's shape (see
// MAIN_SEASON_FINAL_ROUND in constants.js and FINALS_ROUNDS in
// finals/lib/constants.js). If the AFL ever changes the season length these are
// the constants to revisit — this script is what notices.
const MAIN_SEASON_FINAL_ROUND = 24;
const AFL_FINALS_ROUNDS = [25, 26, 27, 28, 29];
const DUZZA_FINALS_ROUNDS = [26, 27, 28, 29];
const LEAGUE_SIZE = 8;
const SQUAD_SIZE = 18;

const C = { reset: "\x1b[0m", dim: "\x1b[2m", bold: "\x1b[1m", green: "\x1b[32m", yellow: "\x1b[33m", red: "\x1b[31m", cyan: "\x1b[36m" };
const tally = { ok: 0, warn: 0, fail: 0 };
const ok   = (msg) => { tally.ok++;   console.log(`  ${C.green}✓${C.reset} ${msg}`); };
const info = (msg) => {               console.log(`  ${C.dim}·${C.reset} ${C.dim}${msg}${C.reset}`); };
const warn = (msg, fix) => { tally.warn++; console.log(`  ${C.yellow}⚠${C.reset} ${msg}`); if (fix) console.log(`      ${C.dim}→ ${fix}${C.reset}`); };
const fail = (msg, fix) => { tally.fail++; console.log(`  ${C.red}✗${C.reset} ${msg}`); if (fix) console.log(`      ${C.dim}→ ${fix}${C.reset}`); };
const section = (t) => console.log(`\n${C.bold}${C.cyan}${t}${C.reset}`);
const yearArg = YEAR === season.calendarSeasonYear() ? "" : ` -- --year=${YEAR}`;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

// ── 1. Season ────────────────────────────────────────────────────────────────
function checkSeason() {
  section(`Season ${YEAR}`);
  const calendar = season.calendarSeasonYear();
  if (YEAR === calendar) ok(`${YEAR} is the live season (Melbourne calendar year)`);
  else info(`Checking ${YEAR}; the live season is ${calendar} — the app switches by itself at midnight 1 Jan ${YEAR}, Melbourne time`);
  if (season.SEASONS[YEAR]) ok(`${YEAR} has an entry in SEASONS (src/app/lib/season.js)`);
  else info(`${YEAR} has no entry in SEASONS — fine: the AFL comp season id is looked up live and the finals window uses the default`);
}

// ── 2. Fixture file ──────────────────────────────────────────────────────────
function checkFixtures() {
  section("Fixtures");
  const file = path.join(__dirname, "public", `afl-${YEAR}.json`);
  if (!fs.existsSync(file)) {
    fail(`public/afl-${YEAR}.json is missing — the app cannot seed ${YEAR}_fixtures and the notifier cannot run`,
      `npm run season:fixtures${yearArg}   (then commit the file)`);
    return null;
  }
  let fixtures;
  try { fixtures = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { fail(`public/afl-${YEAR}.json is not valid JSON (${e.message})`, `npm run season:fixtures${yearArg}`); return null; }
  if (!Array.isArray(fixtures) || fixtures.length === 0) { fail(`public/afl-${YEAR}.json is empty`, `npm run season:fixtures${yearArg}`); return null; }

  const rounds = [...new Set(fixtures.map(f => Number(f.RoundNumber)))].sort((a, b) => a - b);
  ok(`public/afl-${YEAR}.json: ${fixtures.length} matches, rounds ${rounds[0]}–${rounds[rounds.length - 1]}`);
  info(season.hasOpeningRound(fixtures)
    ? "Season starts with an Opening Round (round 0)"
    : "No Opening Round this season — it starts at Round 1 (handled automatically)");

  const wrongYear = fixtures.filter(f => !String(f.DateUtc).startsWith(String(YEAR)));
  if (wrongYear.length) fail(`${wrongYear.length} fixture(s) are not dated in ${YEAR} — wrong file contents?`, `npm run season:fixtures${yearArg}`);

  // Shape the app's round logic relies on.
  const haRounds = rounds.filter(r => r >= 1 && fixtures.filter(f => Number(f.RoundNumber) === r).length >= 5);
  const lastHa = Math.max(...haRounds);
  if (lastHa === MAIN_SEASON_FINAL_ROUND) ok(`Home-and-away season ends at Round ${lastHa}, as the app expects`);
  else fail(`Home-and-away season ends at Round ${lastHa}, but the app assumes Round ${MAIN_SEASON_FINAL_ROUND}`,
    "Review MAIN_SEASON_FINAL_ROUND (constants.js), the 22–24 finals rounds (finals_utils.js) and FINALS_ROUNDS — see SEASON_ROLLOVER.md");
  const missingFinals = AFL_FINALS_ROUNDS.filter(r => !rounds.includes(r));
  const placeholderRows = fixtures.filter(f => !isRealFixture(f)).length;
  if (missingFinals.length === 0 && placeholderRows > 0) info(`AFL finals rounds ${AFL_FINALS_ROUNDS[0]}–${AFL_FINALS_ROUNDS[AFL_FINALS_ROUNDS.length - 1]} are placeholders for now (${placeholderRows} rows like "1st v 4th") — the app ignores them and syncs the real matchups from the AFL API in September`);
  else if (missingFinals.length === 0) ok(`AFL finals rounds ${AFL_FINALS_ROUNDS[0]}–${AFL_FINALS_ROUNDS[AFL_FINALS_ROUNDS.length - 1]} are in the file (Duzza Finals uses ${DUZZA_FINALS_ROUNDS[0]}–${DUZZA_FINALS_ROUNDS[DUZZA_FINALS_ROUNDS.length - 1]})`);
  else warn(`AFL finals rounds ${missingFinals.join(", ")} are not in the file yet`, "They are synced from the AFL API in September; re-check then");

  // Every club name must resolve, or lockouts/tips silently skip that club.
  const haFixtures = fixtures.filter(f => Number(f.RoundNumber) <= MAIN_SEASON_FINAL_ROUND);
  const names = new Set(haFixtures.flatMap(f => [f.HomeTeam, f.AwayTeam]));
  const unknown = [...names].filter(n => !findTeamSlug(n));
  if (unknown.length === 0) ok(`All ${names.size} club names are recognised`);
  else fail(`Unrecognised club name(s): ${unknown.join(", ")}`, "Add them to TEAM_ALIASES in src/app/lib/lockoutShared.js (and SQUIGGLE_TEAMS / SPORTSBET_ALIASES)");
  if (names.size !== 18) warn(`${names.size} clubs in the fixture (the app's team tables list 18)`, "A new club needs adding to TEAM_ALIASES and the abbreviation maps");

  // Placeholder kickoffs: a whole round dumped on one day. Harmless — the app
  // self-heals them from the AFL API — but worth knowing about.
  const placeholder = haRounds.filter(r => {
    const days = new Set(fixtures.filter(f => Number(f.RoundNumber) === r).map(f => String(f.DateUtc).slice(0, 10)));
    return days.size === 1;
  });
  if (placeholder.length) info(`Rounds ${placeholder.join(", ")} still carry placeholder kickoff times (the AFL hasn't released them; corrected automatically when it does)`);

  const byes = teamByeRounds(fixtures, { lastRound: MAIN_SEASON_FINAL_ROUND });
  info(byes.rounds.length ? `Bye rounds: ${byes.rounds.join(", ")} (the draft assistant reads these from the file)` : "No bye rounds found");

  return fixtures;
}

// ── 3. Duzza Finals window ───────────────────────────────────────────────────
function checkFinalsWindow(fixtures) {
  section("Duzza Finals window");
  const win = season.duzzaFinalsWindow(YEAR);
  const label = `${day(win.start)} → ${day(win.end)}`;
  if (win.isDefault) info(`Using the default window ${label} (no duzzaFinalsWindow set for ${YEAR})`);
  else info(`Configured window ${label}`);
  if (!fixtures) return;

  const times = (rs) => fixtures.filter(f => rs.includes(Number(f.RoundNumber))).map(f => new Date(f.DateUtc).getTime()).filter(Number.isFinite);
  const mainGf = times([MAIN_SEASON_FINAL_ROUND]);
  const finals = times(AFL_FINALS_ROUNDS);
  if (finals.length === 0) { info("No finals fixtures to compare against yet"); return; }
  const firstFinal = Math.min(...finals);
  const lastFinal = Math.max(...finals);
  const fix = `Set SEASONS[${YEAR}].duzzaFinalsWindow in src/app/lib/season.js`;
  let good = true;
  if (mainGf.length && win.start <= Math.max(...mainGf)) {
    good = false;
    warn(`Window opens ${day(win.start)}, before the main comp's Grand Final round (${MAIN_SEASON_FINAL_ROUND}) has finished (${day(Math.max(...mainGf))}) — the landing page would flip to Duzza Finals early`, fix);
  }
  if (win.start > firstFinal) { good = false; warn(`Window opens ${day(win.start)}, after the first final (${day(firstFinal)})`, fix); }
  if (win.end < lastFinal + 24 * 3600 * 1000) { good = false; warn(`Window closes ${day(win.end)}, but the last final is ${day(lastFinal)}`, fix); }
  if (good) ok(`Window covers the finals in the fixture file (${day(firstFinal)} → ${day(lastFinal)})`);
  if (Object.keys(season.duzzaFinalsWeekHints(YEAR)).length === 0) info(`No date hints for the /finals rules page (shows "TBC") — optional: SEASONS[${YEAR}].duzzaFinalsWeekHints`);
}

// ── 4. AFL API ───────────────────────────────────────────────────────────────
async function checkAflApi(fixtures) {
  section("AFL API");
  if (OFFLINE) { info("Skipped (--offline)"); return; }

  let compSeasons;
  try {
    const res = await fetch(season.AFL_COMP_SEASONS_URL, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    compSeasons = (await res.json()).compSeasons;
  } catch (e) {
    warn(`Could not reach the AFL API (${e.message}) — skipping the AFL checks`, "Re-run later, or pass --offline");
    return;
  }

  const live = season.pickCompSeasonId(compSeasons, YEAR);
  const pinned = season.SEASONS[YEAR]?.aflCompSeasonId ?? null;
  if (live === null) {
    fail(`The AFL API has no "${YEAR} … Premiership" comp season yet`, "Nothing to do but wait for the AFL to publish it");
    return;
  }
  if (pinned === null) ok(`AFL compSeasonId for ${YEAR} is ${live} (discovered live; not pinned — optional to add to SEASONS)`);
  else if (pinned === live) ok(`AFL compSeasonId for ${YEAR} is ${live} (matches SEASONS)`);
  else fail(`SEASONS[${YEAR}].aflCompSeasonId is ${pinned} but the AFL API says ${live}`, `Fix it in src/app/lib/season.js`);

  if (!fixtures) return;
  // Round numbering sanity: the first round of our file must be the same games
  // as the same-numbered AFL API round.
  try {
    await getAFLToken().then(async (token) => {
      const firstRound = Math.min(...fixtures.map(f => Number(f.RoundNumber)));
      const res = await fetch(aflMatchesUrl(firstRound, 30), { headers: { "x-media-mis-token": token }, signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`matches HTTP ${res.status}`);
      const matches = (await res.json()).matches || [];
      const key = (h, a) => `${h}|${a}`;
      const api = new Set(matches.map(m => key(
        aflTeamNameToSlug(m.home?.team?.club?.name || m.home?.team?.name),
        aflTeamNameToSlug(m.away?.team?.club?.name || m.away?.team?.name))));
      const ours = fixtures.filter(f => Number(f.RoundNumber) === firstRound).map(f => key(findTeamSlug(f.HomeTeam), findTeamSlug(f.AwayTeam)));
      const hits = ours.filter(k => api.has(k)).length;
      if (hits === ours.length) ok(`Round ${firstRound}: all ${hits} games match the AFL API's round ${firstRound} (round numbering lines up)`);
      else if (matches.length === 0 && firstRound === 0) info("AFL API has no round 0 — the Opening Round is its round 1 (the +1 offset is detected automatically)");
      else fail(`Round ${firstRound}: only ${hits}/${ours.length} games match AFL API round ${firstRound}`, "Fixture file and AFL API disagree — re-download the fixtures and re-run");
    });
  } catch (e) {
    warn(`Could not compare round numbering with the AFL API (${e.message})`);
  }
}

// ── 5. Static bits ───────────────────────────────────────────────────────────
function checkStatic() {
  section("Code & config");
  if (STATIC_INJURIES_YEAR === YEAR) ok(`Static injury fallback is for ${YEAR}`);
  else info(`Static injury fallback is from ${STATIC_INJURIES_YEAR} — ignored for ${YEAR} (the scraped list is used; refreshing the static one is optional)`);
  const past = season.pastSeasons(YEAR);
  info(`Past Seasons page will list: ${past.length ? past.join(", ") : "(none)"}`);
}

// ── 6. MongoDB ───────────────────────────────────────────────────────────────
async function checkMongo(fixtures) {
  section("MongoDB");
  const uri = process.env.MONGODB_URI;
  if (!uri) { info("Skipped — MONGODB_URI is not set (.env.local)"); return; }
  const { MongoClient } = require("mongodb");
  const client = new MongoClient(uri, { connectTimeoutMS: 10000, serverSelectionTimeoutMS: 10000 });
  try {
    await client.connect();
    const db = client.db("afl_database");
    const count = (name, q = {}) => db.collection(name).countDocuments(q);

    // Last season wrapped up → this season's draft order.
    const standings = await db.collection(`${LAST_YEAR}_final_standings`).findOne({ year: LAST_YEAR });
    if (standings?.standings?.length === LEAGUE_SIZE) {
      ok(`${LAST_YEAR}_final_standings saved — ${YEAR} draft order: ${standings.standings.map(s => s.userId).join(", ")}`);
    } else {
      fail(`${LAST_YEAR}_final_standings is not saved — the ${YEAR} draft would use a stale hardcoded order`,
        `App → Past Seasons → ${LAST_YEAR} → Season Ladder → pick Round ${MAIN_SEASON_FINAL_ROUND} → "Save Draft Order"`);
    }

    const lastStats = await count(`${LAST_YEAR}_game_results`);
    if (lastStats > 0) ok(`${LAST_YEAR}_game_results: ${lastStats} rows (pre-season lineups and the draft assistant rank on these)`);
    else warn(`${LAST_YEAR}_game_results is empty — no last-season baseline for pre-season lineups or the draft assistant`);

    const players = await count(`${YEAR}_players`);
    if (players >= 600) ok(`${YEAR}_players: ${players} players`);
    else if (players > 0) warn(`${YEAR}_players has only ${players} players — looks incomplete`, `npm run season:players${yearArg}`);
    else fail(`${YEAR}_players is empty — nobody can be drafted or selected`, `npm run season:players${yearArg}   (re-run after the AFL's pre-season and mid-season list changes)`);

    const fx = await count(`${YEAR}_fixtures`);
    if (fx === 0) info(`${YEAR}_fixtures is empty — the app seeds it from public/afl-${YEAR}.json on first load`);
    else {
      // Compare the home-and-away rounds only: finals rows are synced into
      // Mongo from the AFL API and legitimately differ from the file.
      const fxHa = await count(`${YEAR}_fixtures`, { RoundNumber: { $lte: MAIN_SEASON_FINAL_ROUND } });
      const fileHa = fixtures ? fixtures.filter(f => Number(f.RoundNumber) <= MAIN_SEASON_FINAL_ROUND && isRealFixture(f)).length : null;
      if (fileHa !== null && fxHa !== fileHa) warn(`${YEAR}_fixtures has ${fxHa} home-and-away fixtures but the JSON file has ${fileHa}`, `Before Round 1 (no tips or finals rows yet) it is safe to drop ${YEAR}_fixtures and let the app re-seed it; mid-season, fix the odd rows by hand instead`);
      else ok(`${YEAR}_fixtures: ${fx} fixtures`);
      const stale = (await db.collection(`${YEAR}_fixtures`).find({}, { projection: { HomeTeam: 1, AwayTeam: 1, _id: 0 } }).toArray()).filter(f => !isRealFixture(f)).length;
      if (stale > 0) warn(`${YEAR}_fixtures holds ${stale} placeholder finals row(s) ("1st v 4th")`, `Delete them (rows whose teams are not clubs) — the finals sync also clears each one once the AFL confirms that round`);
    }

    const picks = await count(`${YEAR}_draft_picks`, { Active: 1 });
    const total = LEAGUE_SIZE * SQUAD_SIZE;
    if (picks >= total) ok(`${YEAR} draft complete (${picks} picks)`);
    else if (picks > 0) warn(`${YEAR} draft in progress: ${picks}/${total} picks`);
    else info(`${YEAR} draft not started (0/${total} picks) — run it from the app's Draft page`);

    const squadRows = await db.collection(`${YEAR}_squads`).aggregate([
      { $match: { Active: 1 } }, { $group: { _id: "$user_id", n: { $sum: 1 } } },
    ]).toArray();
    if (squadRows.length === 0) info(`${YEAR}_squads is empty — filled by the draft`);
    else {
      const short = squadRows.filter(r => r.n !== SQUAD_SIZE);
      if (squadRows.length === LEAGUE_SIZE && short.length === 0) ok(`${YEAR}_squads: ${LEAGUE_SIZE} squads of ${SQUAD_SIZE}`);
      else warn(`${YEAR}_squads: ${squadRows.map(r => `user ${r._id}=${r.n}`).sort().join(", ")} (expected ${LEAGUE_SIZE} × ${SQUAD_SIZE})`);
    }

    const inj = await db.collection("injuries").findOne({ _id: `injuries_${YEAR}` }, { projection: { updated: 1 } });
    if (inj) ok(`Injury list for ${YEAR} present (updated ${inj.updated ? day(new Date(inj.updated).getTime()) : "?"})`);
    else info(`No scraped injury list for ${YEAR} yet — the Update Injuries workflow creates it (Wed/Thu), or open /api/update-injuries`);
  } catch (e) {
    warn(`MongoDB checks failed (${e.message})`);
  } finally {
    await client.close().catch(() => {});
  }
}

async function main() {
  console.log(`${C.bold}DuzzaTip season check${C.reset}`);
  checkSeason();
  const fixtures = checkFixtures();
  checkFinalsWindow(fixtures);
  await checkAflApi(fixtures);
  checkStatic();
  await checkMongo(fixtures);

  console.log(`\n${C.bold}${tally.ok} ready, ${tally.warn} to look at, ${tally.fail} blocking${C.reset}`);
  if (tally.fail) console.log(`${C.red}Not ready for ${YEAR} yet — fix the ✗ items above.${C.reset}`);
  else if (tally.warn) console.log(`${C.yellow}${YEAR} will run; the ⚠ items are worth a look.${C.reset}`);
  else console.log(`${C.green}${YEAR} is ready.${C.reset}`);
  process.exit(tally.fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
