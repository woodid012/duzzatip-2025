// src/app/lib/draftData.js
//
// Year-agnostic building blocks for the pre-season draft tools
// (draft-assistant.js). Pure functions over plain arrays — no file or database
// access — so the same code serves every season: the caller hands in LAST
// season's and the PRIOR season's `<year>_game_results` rows, this season's
// player list and this season's fixtures.
//
// CommonJS so the root CLI scripts can require it.

const { findTeamSlug } = require("./lockoutShared");

const STAT_KEYS = ["kicks", "handballs", "marks", "tackles", "hitouts", "goals", "behinds"];

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// Group `<year>_game_results` rows into per-player game lists.
// Drops pre-season/Opening Round (round < 1), sub-affected appearances (a
// recorded time-on-ground under `minTog`%) and duplicate rows for a round.
// Rows with no TOG recorded (all of 2025) are kept.
function gamesByPlayer(rows, { minTog = 50 } = {}) {
  const out = {};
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
    const game = {};
    for (const k of STAT_KEYS) game[k] = num(r[k]);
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

module.exports = { STAT_KEYS, gamesByPlayer, averageStats, buildDraftPlayers, teamByeRounds };
