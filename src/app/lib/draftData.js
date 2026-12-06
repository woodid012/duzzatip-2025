// src/app/lib/draftData.js
//
// Year-agnostic building blocks for the pre-season draft tools
// (draft-assistant.js, simulate-draft.js, generate-draft-guide.js). Pure
// functions over plain arrays and objects — no file or database access — so
// the same code serves every season: the caller hands in LAST season's and the
// PRIOR season's `<year>_game_results` rows, this season's player list and
// this season's fixtures.
//
// CommonJS so the root CLI scripts can require it.

const { findTeamSlug } = require("./lockoutShared");

const STAT_KEYS = ["kicks", "handballs", "marks", "tackles", "hitouts", "goals", "behinds"];

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// Walk `<year>_game_results` rows, yielding the ones that count as a game:
// drops pre-season/Opening Round (round < 1), sub-affected appearances (a
// recorded time-on-ground under `minTog`%) and duplicate rows for a round.
// Rows with no TOG recorded (all of 2025) are kept.
function* eligibleRows(rows, { minTog = 50 } = {}) {
  const seen = new Set();
  for (const r of rows || []) {
    const name = (r.player_name || "").trim();
    const round = Number(r.round);
    if (!name || !Number.isFinite(round) || round < 1) continue;
    const tog = Number(r.timeOnGroundPercentage);
    if (Number.isFinite(tog) && tog > 0 && tog < minTog) continue;
    const key = `${name}|${round}`;
    if (seen.has(key)) continue;
    seen.add(key);
    yield { name, round, row: r };
  }
}

// Group `<year>_game_results` rows into per-player game lists (see
// eligibleRows for what is dropped).
function gamesByPlayer(rows, opts) {
  const out = {};
  for (const { name, row } of eligibleRows(rows, opts)) {
    const game = {};
    for (const k of STAT_KEYS) game[k] = num(row[k]);
    (out[name] = out[name] || []).push(game);
  }
  return out;
}

function averageStats(games) {
  const avg = {};
  for (const k of STAT_KEYS) avg[k] = games.reduce((a, g) => a + g[k], 0) / games.length;
  return avg;
}

/**
 * Build the draftable player pool with blended position scores.
 *
 * Blend: 60% last season / 40% prior season; flipped to 40/60 when last season
 * is a thin sample (<10 games) and the prior one is not (>10); a single season
 * on its own when that is all there is. Players need 3+ games in at least one
 * of the two seasons, and must be on this season's list.
 *
 * @param {Object} o
 * @param {Object<string,Array>} o.lastGames   gamesByPlayer() of last season
 * @param {Object<string,Array>} o.priorGames  gamesByPlayer() of the season before
 * @param {Map<string,string>}   o.available   this season's players: name -> team
 * @param {Object<string,Function>} o.positions position name -> score formula
 * @param {number} o.lastYear   label for last season (e.g. 2026)
 * @param {number} o.priorYear  label for the season before (e.g. 2025)
 */
function buildDraftPlayers({ lastGames, priorGames, available, positions, lastYear, priorYear }) {
  const players = [];
  const names = new Set([...Object.keys(lastGames || {}), ...Object.keys(priorGames || {})]);
  const round1 = (v) => Math.round(v * 10) / 10;

  for (const name of names) {
    const team = available.get(name);
    if (!team) continue;
    const nLast = lastGames?.[name]?.length || 0;
    const nPrior = priorGames?.[name]?.length || 0;
    if (nLast < 3 && nPrior < 3) continue;

    const avgLast = nLast >= 3 ? averageStats(lastGames[name]) : null;
    const avgPrior = nPrior >= 1 ? averageStats(priorGames[name]) : null;

    let wLast, wPrior;
    if (avgLast && avgPrior) { wLast = (nLast < 10 && nPrior > 10) ? 0.4 : 0.6; wPrior = 1 - wLast; }
    else if (avgLast) { wLast = 1; wPrior = 0; }
    else { wLast = 0; wPrior = 1; }

    const blended = {};
    for (const k of STAT_KEYS) blended[k] = (avgLast ? avgLast[k] : 0) * wLast + (avgPrior ? avgPrior[k] : 0) * wPrior;

    const posScores = {}, posScoresLast = {}, posScoresPrior = {};
    let bestPos = "", bestAvg = 0;
    for (const [posName, formula] of Object.entries(positions)) {
      const avg = formula(blended);
      posScores[posName] = round1(avg);
      if (avg > bestAvg) { bestAvg = avg; bestPos = posName; }
      posScoresLast[posName] = avgLast ? round1(formula(avgLast)) : null;
      posScoresPrior[posName] = avgPrior ? round1(formula(avgPrior)) : null;
    }

    let flag = "";
    if (avgLast && avgPrior && nLast >= 5 && nPrior >= 5) {
      const bestPriorScore = Math.max(...Object.values(positions).map(f => f(avgPrior)));
      const bestLastScore = Math.max(...Object.values(positions).map(f => f(avgLast)));
      if (bestPriorScore > bestLastScore * 1.25 && bestPriorScore > 20) flag = "BOUNCE BACK";
      else if (bestLastScore > bestPriorScore * 1.25 && nLast < 15) flag = "INJURY RISK";
    }

    players.push({
      name, team, gamesLast: nLast, gamesPrior: nPrior,
      posScores, posScoresLast, posScoresPrior,
      bestPos, bestAvg: round1(bestAvg),
      compositeValue: Math.max(...Object.values(posScores)),
      flag,
      blend: wLast > 0 && wPrior > 0
        ? `${Math.round(wLast * 100)}/${Math.round(wPrior * 100)}`
        : (wLast > 0 ? `${lastYear} only` : `${priorYear} only`),
    });
  }
  return players;
}

/**
 * Work out every club's bye rounds from the season's fixture list, so the bye
 * table never has to be typed in by hand again.
 *
 * A bye is a home-and-away round (1..lastRound) that has games but not one for
 * that club. Returns { byTeam: { <team slug>: [rounds] }, rounds: [all bye
 * rounds, ascending] }. Look a club up with any name/abbreviation via
 * findTeamSlug().
 */
function teamByeRounds(fixtures, { lastRound = 24 } = {}) {
  const playing = new Map(); // round -> Set(slug)
  const clubs = new Set();
  for (const f of fixtures || []) {
    const r = Number(f.RoundNumber);
    if (!Number.isFinite(r) || r < 1 || r > lastRound) continue;
    for (const teamName of [f.HomeTeam, f.AwayTeam]) {
      const slug = findTeamSlug(teamName);
      if (!slug) continue;
      clubs.add(slug);
      if (!playing.has(r)) playing.set(r, new Set());
      playing.get(r).add(slug);
    }
  }
  const byTeam = {};
  const all = new Set();
  for (const slug of clubs) byTeam[slug] = [];
  for (const [r, set] of [...playing.entries()].sort((a, b) => a[0] - b[0])) {
    for (const slug of clubs) {
      if (!set.has(slug)) { byTeam[slug].push(r); all.add(r); }
    }
  }
  return { byTeam, rounds: [...all].sort((a, b) => a - b) };
}

/**
 * One season's per-player profile for the draft-guide workbook
 * (generate-draft-guide.js): for every position the per-game avg / max / min /
 * total, plus average raw stats. Unlike buildDraftPlayers this scores each
 * GAME and then averages, so caps and bonuses in the formulas apply per game.
 *
 * Rows are `<year>_game_results` docs. Optional row fields used when present:
 * team_name (club that season — the latest round wins), startingPosition
 * (most common one becomes aflPos), timeOnGroundPercentage and
 * dreamTeamPoints (averaged over the games that recorded them, else null).
 *
 * Returns an array sorted by best position average, best first. Players with
 * fewer than `minGames` counted games are left out.
 */
function seasonProfiles(rows, positions, { minTog = 50, minGames = 3 } = {}) {
  const round1 = (v) => Math.round(v * 10) / 10;
  const byName = {};
  for (const { name, round, row } of eligibleRows(rows, { minTog })) {
    const game = { round };
    for (const k of STAT_KEYS) game[k] = num(row[k]);
    game.tog = num(row.timeOnGroundPercentage);
    game.fantasy = num(row.dreamTeamPoints);
    game.team = (row.team_name || "").trim();
    game.aflPos = (row.startingPosition || "").trim();
    (byName[name] = byName[name] || []).push(game);
  }

  const avgOfRecorded = (games, key) => {
    const vals = games.map(g => g[key]).filter(v => v > 0);
    return vals.length ? round1(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
  };

  const profiles = [];
  for (const [name, games] of Object.entries(byName)) {
    const n = games.length;
    if (n < minGames) continue;

    const posScores = {};
    let bestPos = "", bestAvg = 0;
    for (const [posName, formula] of Object.entries(positions)) {
      const scores = games.map(g => formula(g));
      const total = scores.reduce((a, b) => a + b, 0);
      const avg = round1(total / n);
      posScores[posName] = { avg, max: Math.max(...scores), min: Math.min(...scores), total };
      if (avg > bestAvg) { bestAvg = avg; bestPos = posName; }
    }

    const avgStats = {};
    for (const k of STAT_KEYS) avgStats[k] = round1(games.reduce((a, g) => a + g[k], 0) / n);
    avgStats.disposals = round1(games.reduce((a, g) => a + g.kicks + g.handballs, 0) / n);
    avgStats.tog = avgOfRecorded(games, "tog");
    avgStats.fantasyPts = avgOfRecorded(games, "fantasy");

    const posCount = {};
    for (const g of games) if (g.aflPos) posCount[g.aflPos] = (posCount[g.aflPos] || 0) + 1;
    const aflPos = Object.entries(posCount).sort((a, b) => b[1] - a[1])[0]?.[0] || "";
    const latest = games.filter(g => g.team).sort((a, b) => b.round - a.round)[0];

    profiles.push({ name, team: latest ? latest.team : "", games: n, aflPos, bestPos, bestAvg, posScores, avgStats });
  }
  return profiles.sort((a, b) => b.bestAvg - a.bestAvg);
}

/**
 * The draft order (userIds, spoon first) from a `<year>_final_standings` doc
 * { year, standings: [{ userId, ... }] }. Anything other than a full table of
 * `teams` entries falls back to `fallback` — callers should warn loudly when
 * `fromStandings` is false.
 */
function draftOrderFromStandings(doc, fallback, { teams = 8 } = {}) {
  const ids = Array.isArray(doc?.standings) ? doc.standings.map(s => s?.userId) : [];
  if (ids.length === teams && ids.every(id => id !== undefined && id !== null)) {
    return { order: ids, fromStandings: true };
  }
  return { order: [...fallback], fromStandings: false };
}

// Every pick of a snake draft: odd rounds run in `order`, even rounds reversed.
function snakePicks(order, rounds = 18) {
  const picks = [];
  for (let round = 1; round <= rounds; round++) {
    const o = round % 2 === 1 ? [...order] : [...order].reverse();
    o.forEach(userId => picks.push({ pick: picks.length + 1, round, userId }));
  }
  return picks;
}

/**
 * Put `sheet` into a SheetJS workbook object under `name`, replacing a sheet
 * of that name if there is one (so the draft scripts can be re-run, in any
 * order, against the same file). `hidden` hides the tab — ignored when it
 * would leave the workbook with no visible sheet, which Excel rejects.
 * Plain object surgery: no dependency on the xlsx package.
 */
function upsertSheet(wb, name, sheet, { hidden = false } = {}) {
  if (!wb.SheetNames) wb.SheetNames = [];
  if (!wb.Sheets) wb.Sheets = {};
  if (!wb.Workbook) wb.Workbook = {};
  const meta = wb.Workbook.Sheets || (wb.Workbook.Sheets = []);
  while (meta.length < wb.SheetNames.length) meta.push({});

  const at = wb.SheetNames.indexOf(name);
  if (at >= 0) { wb.SheetNames.splice(at, 1); meta.splice(at, 1); }
  const othersVisible = meta.some(m => !m || !m.Hidden);
  wb.SheetNames.push(name);
  wb.Sheets[name] = sheet;
  meta.push({ Hidden: hidden && othersVisible ? 1 : 0 });
  return wb;
}

module.exports = {
  STAT_KEYS, gamesByPlayer, averageStats, buildDraftPlayers, teamByeRounds,
  seasonProfiles, draftOrderFromStandings, snakePicks, upsertSheet,
};
