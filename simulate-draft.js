#!/usr/bin/env node
/**
 * DuzzaTip Snake Draft Simulator (any season — see src/app/lib/season.js)
 * Run: npm run draft:simulate            (or: node simulate-draft.js)
 *      npm run draft:simulate -- --year=2027
 *
 * Simulates the whole 18-round snake draft: MY_USER picks with a
 * position-filling strategy, everyone else takes the best player left by
 * normalised position score. Prints the plan and writes it to the
 * "DT-My Draft Plan" sheet of ./public/draft-guide-<year>.xlsx (the workbook is
 * created if it is not there; other sheets in it are left alone).
 *
 * Nothing to edit for a new year. Reads from MongoDB (afl_database):
 *   <year-1>_game_results, <year-2>_game_results   stats (blended)
 *   <year>_players                                 the draftable pool
 *   <year-1>_final_standings                       the draft order
 *
 * Blending (src/app/lib/draftData.js buildDraftPlayers):
 *   - Default: 60% last season, 40% the season before
 *   - Thin last season (<10 games) but a full prior one (>10): 40% / 60%
 *   - Flags: BOUNCE BACK (prior season much better), INJURY RISK (last season
 *     much better, on few games — may regress)
 */

const fs = require("fs");
const path = require("path");
const XLSX = require("xlsx");
const { CURRENT_YEAR } = require("./src/app/lib/season");
const {
  gamesByPlayer, buildDraftPlayers, draftOrderFromStandings, snakePicks, upsertSheet,
} = require("./src/app/lib/draftData");

const POSITIONS = {
  "Full Forward": (s) => s.goals * 9 + s.behinds,
  "Midfielder": (s) => {
    const d = s.kicks + s.handballs;
    return Math.min(d, 30) + Math.max(0, d - 30) * 3;
  },
  "Offensive": (s) => s.goals * 7 + s.kicks,
  "Tall Forward": (s) => s.goals * 6 + s.marks * 2,
  "Tackler": (s) => s.tackles * 4 + s.handballs,
  "Ruck": (s) => {
    const t = s.hitouts + s.marks;
    if (t <= 18) return t;
    const reg = Math.max(0, 18 - s.hitouts);
    return s.hitouts + reg + (s.marks - reg) * 3;
  }
};

const POS_SHORT = { "Full Forward": "FF", "Midfielder": "MID", "Offensive": "OFF", "Tall Forward": "TF", "Tackler": "TAK", "Ruck": "RUC" };
const POS_LIST = Object.keys(POSITIONS);

const POS_CAPS = {
  "Full Forward": 3,
  "Midfielder": 4,
  "Offensive": 3,
  "Tall Forward": 3,
  "Tackler": 4,
  "Ruck": 3
};

const MY_USER = 4;
// Fallback draft order (spoon first). The real one is read from
// `<year-1>_final_standings` — saved from the ladder page's "Save Draft Order"
// button.
const FALLBACK_DRAFT_ORDER = [6, 4, 7, 8, 1, 3, 2, 5];
const SHEET_NAME = "DT-My Draft Plan";

const outputFile = (year) => path.join(__dirname, "public", `draft-guide-${year}.xlsx`);

// ===== Build the blended player DB (pure) =====
// lastRows / priorRows: `<year>_game_results` docs; playerDocs: `<year>_players`
// docs { player_name, team_name }.
function buildPlayers({ lastRows, priorRows, playerDocs, lastYear, priorYear }) {
  const available = new Map();
  for (const d of playerDocs || []) {
    if (d.player_name && d.team_name) available.set(d.player_name.trim(), d.team_name.trim());
  }
  const players = buildDraftPlayers({
    lastGames: gamesByPlayer(lastRows),
    priorGames: gamesByPlayer(priorRows),
    available,
    positions: POSITIONS,
    lastYear,
    priorYear,
  });

  // Composite ranking (how the others draft): each position score normalised
  // to 0–100 across the pool, a player's value being their best one.
  for (const posName of POS_LIST) {
    const max = Math.max(...players.map(p => p.posScores[posName]));
    const min = Math.min(...players.map(p => p.posScores[posName]));
    for (const p of players) {
      if (!p.normScores) p.normScores = {};
      p.normScores[posName] = max > min ? ((p.posScores[posName] - min) / (max - min)) * 100 : 50;
    }
  }
  for (const p of players) {
    p.compositeValue = Math.max(...Object.values(p.normScores));
    p.games = p.gamesLast || p.gamesPrior;
  }
  return players;
}

// ===== Smart pick for my team =====
function pickForMyTeam(availPlayers, pickIdx, myPosCounts) {
  let bestChoice = null;
  let bestScore = -Infinity;
  const unfilledPositions = POS_LIST.filter(p => myPosCounts[p] === 0);

  for (const player of availPlayers) {
    for (const posName of POS_LIST) {
      if (myPosCounts[posName] >= POS_CAPS[posName]) continue;
      const rawScore = player.posScores[posName];
      let value;

      if (pickIdx < 6) {
        if (unfilledPositions.includes(posName)) { value = rawScore * 3; }
        else if (myPosCounts[posName] === 1) { value = rawScore * 0.5; }
        else { value = rawScore * 0.1; }
      } else if (pickIdx < 9) {
        if (unfilledPositions.includes(posName)) { value = rawScore * 4; }
        else if (myPosCounts[posName] === 1) { value = rawScore * 1.5; }
        else { value = rawScore * 0.2; }
      } else if (pickIdx < 14) {
        if (unfilledPositions.includes(posName)) { value = rawScore * 5; }
        else if (myPosCounts[posName] === 1) { value = rawScore * 2; }
        else if (myPosCounts[posName] === 2) { value = rawScore * 1; }
        else { value = rawScore * 0.3; }
      } else {
        if (myPosCounts[posName] < 2) { value = rawScore * 2; }
        else { value = rawScore * 0.8; }
      }

      const aboveAvgPositions = POS_LIST.filter(p =>
        player.posScores[p] > (posName === "Ruck" ? 20 : posName === "Tackler" ? 25 : 15)
      ).length;
      if (aboveAvgPositions >= 2) value *= 1.1;
      if (aboveAvgPositions >= 3) value *= 1.15;

      if (value > bestScore) {
        bestScore = value;
        bestChoice = { player, pos: posName, value };
      }
    }
  }
  return bestChoice;
}

const byComposite = (a, b) => b.compositeValue - a.compositeValue;

// ===== Simulate the draft (pure) =====
function simulateDraft(players, draftOrder, myUser = MY_USER) {
  const allPicks = snakePicks(draftOrder, 18);
  const myPickNums = allPicks.filter(p => p.userId === myUser).map(p => p.pick);

  const drafted = new Set();
  const myDraftLog = [];
  const myPosCounts = {};
  POS_LIST.forEach(p => myPosCounts[p] = 0);

  for (const pick of allPicks) {
    const available = players.filter(p => !drafted.has(p.name));
    if (pick.userId === myUser) {
      const choice = pickForMyTeam(available, myDraftLog.length, myPosCounts);
      if (choice) {
        drafted.add(choice.player.name);
        myPosCounts[choice.pos]++;
        myDraftLog.push({
          pick: pick.pick, round: pick.round,
          player: choice.player.name, team: choice.player.team,
          pos: choice.pos, posScore: choice.player.posScores[choice.pos],
          games: choice.player.games,
          gamesLast: choice.player.gamesLast,
          gamesPrior: choice.player.gamesPrior,
          blend: choice.player.blend,
          flag: choice.player.flag,
          allScores: { ...choice.player.posScores },
        });
      }
    } else {
      const best = available.sort(byComposite)[0];
      if (best) drafted.add(best.name);
    }
  }

  // Optimal starting lineup
  const lineup = {};
  const used = new Set();
  for (let pass = 0; pass < 6; pass++) {
    for (const posName of POS_LIST) {
      if (lineup[posName]) continue;
      const candidates = myDraftLog
        .filter(d => !used.has(d.player))
        .sort((a, b) => b.allScores[posName] - a.allScores[posName]);
      if (candidates.length > 0) {
        const cand = candidates[0];
        const otherUnfilled = POS_LIST.filter(p => p !== posName && !lineup[p]);
        const betterElsewhere = otherUnfilled.some(p => cand.allScores[p] > cand.allScores[posName]);
        if (!betterElsewhere || pass >= 3) {
          lineup[posName] = cand;
          used.add(cand.player);
        }
      }
    }
  }
  const remaining = myDraftLog.filter(d => !used.has(d.player));
  let totalLineupScore = 0;
  for (const posName of POS_LIST) if (lineup[posName]) totalLineupScore += lineup[posName].allScores[posName];
  if (remaining.length > 0) totalLineupScore += remaining[0].posScore * 0.3;

  return { draftOrder, myUser, allPicks, myPickNums, myDraftLog, lineup, remaining, totalLineupScore };
}

// The board as it is expected to fall for the first `count` picks: my picks
// from the plan, everyone else the best composite player left.
function expectedBoard(players, sim, count) {
  const out = [];
  const gone = new Set();
  for (const pick of sim.allPicks.slice(0, count)) {
    const avail = players.filter(p => !gone.has(p.name)).sort(byComposite);
    if (pick.userId === sim.myUser) {
      const d = sim.myDraftLog.find(x => x.pick === pick.pick);
      if (d) { gone.add(d.player); out.push({ ...pick, mine: true, player: d.player, pos: d.pos, score: d.posScore }); }
    } else if (avail[0]) {
      gone.add(avail[0].name);
      out.push({ ...pick, mine: false, player: avail[0].name, pos: avail[0].bestPos, score: avail[0].bestAvg });
    }
  }
  return out;
}

// ===== Sheet rows (pure) =====
function buildPlanSheetRows(players, sim, { year, lastYear, priorYear }) {
  const { myDraftLog, lineup, remaining } = sim;
  const sheetData = [
    [`DUZZATIP ${year} SNAKE DRAFT - BLENDED ${priorYear}+${lastYear} SCORING`],
    ["Draft Order: [" + sim.draftOrder.join(", ") + "]"],
    ["Your picks: " + sim.myPickNums.join(", ")],
    [`Blending: 60/40 (${lastYear}/${priorYear}) default, 40/60 for low-sample ${lastYear}`],
    [""],
    ["DRAFT PLAN"],
    ["Pick#", "Round", "Player", "Team", "Target Position", "DT Score", `${lastYear} Games`, `${priorYear} Games`, "Blend", "Flag",
     "FF", "MID", "OFF", "TF", "TAK", "RUC", "Phase"]
  ];

  myDraftLog.forEach((d, i) => {
    const phase = i < 6 ? "Elite Starter" : i < 9 ? "Core Team" : i < 14 ? "Depth" : "Squad";
    sheetData.push([
      d.pick, d.round, d.player, d.team, d.pos, d.posScore, d.gamesLast, d.gamesPrior, d.blend, d.flag,
      d.allScores["Full Forward"], d.allScores["Midfielder"],
      d.allScores["Offensive"], d.allScores["Tall Forward"],
      d.allScores["Tackler"], d.allScores["Ruck"], phase
    ]);
  });

  sheetData.push([""], ["STARTING LINEUP"]);
  sheetData.push(["Position", "Player", "DT Score", "Flag"]);
  for (const posName of POS_LIST) {
    const p = lineup[posName];
    if (p) sheetData.push([posName, p.player, p.allScores[posName], p.flag]);
  }
  if (remaining.length > 0) sheetData.push(["Bench", remaining[0].player, remaining[0].posScore]);
  if (remaining.length > 1) sheetData.push(["Reserve A", remaining[1].player, "FF/TF/RUC cover"]);
  if (remaining.length > 2) sheetData.push(["Reserve B", remaining[2].player, "OFF/MID/TAK cover"]);

  // Expected board
  sheetData.push([""], ["EXPECTED PICKS BY OTHERS (first 4 rounds)"]);
  sheetData.push(["Pick#", "Round", "User", "Player", "Position", "Score"]);
  for (const b of expectedBoard(players, sim, 32)) {
    sheetData.push([b.pick, b.round, b.mine ? "YOU" : "User " + b.userId, b.player, b.pos, b.score]);
  }

  // Alternatives
  sheetData.push([""], ["ALTERNATIVES (if target taken)"]);
  sheetData.push(["Your Pick#", "Primary", "Pos", "Score", "Alt 1", "Pos", "Score", "Alt 2", "Pos", "Score", "Alt 3", "Pos", "Score"]);
  const gone = new Set();
  for (const pick of sim.allPicks) {
    const avail = players.filter(p => !gone.has(p.name));
    if (pick.userId === sim.myUser) {
      const d = myDraftLog.find(x => x.pick === pick.pick);
      if (d) {
        const alts = avail
          .filter(p => p.name !== d.player)
          .sort((a, b) => b.posScores[d.pos] - a.posScores[d.pos])
          .slice(0, 3);
        sheetData.push([
          d.pick, d.player, d.pos, d.posScore,
          alts[0]?.name || "", alts[0]?.bestPos || "", alts[0]?.posScores[d.pos] || "",
          alts[1]?.name || "", alts[1]?.bestPos || "", alts[1]?.posScores[d.pos] || "",
          alts[2]?.name || "", alts[2]?.bestPos || "", alts[2]?.posScores[d.pos] || ""
        ]);
        gone.add(d.player);
      }
    } else {
      const best = avail.sort(byComposite)[0];
      if (best) gone.add(best.name);
    }
  }

  // Flagged players
  sheetData.push([""], ["FLAGGED PLAYERS"]);
  sheetData.push(["Player", "Team", "Flag", `${lastYear} Games`, `${priorYear} Games`, "Blend", "Best Position", "Best Score"]);
  players.filter(p => p.flag).sort((a, b) => b.bestAvg - a.bestAvg).forEach(p => {
    sheetData.push([p.name, p.team, p.flag, p.gamesLast, p.gamesPrior, p.blend, p.bestPos, p.bestAvg]);
  });

  return sheetData;
}

// Add (or replace) the plan sheet in a workbook object. Hidden when the
// workbook has other sheets, as it always was next to the shared draft board.
function addPlanSheet(wb, sheetData) {
  const ws = XLSX.utils.aoa_to_sheet(sheetData);
  ws["!cols"] = [
    { wch: 8 }, { wch: 6 }, { wch: 25 }, { wch: 6 }, { wch: 16 }, { wch: 9 }, { wch: 10 }, { wch: 10 },
    { wch: 10 }, { wch: 14 }, { wch: 7 }, { wch: 7 }, { wch: 7 }, { wch: 7 }, { wch: 7 }, { wch: 7 }, { wch: 14 }
  ];
  return upsertSheet(wb, SHEET_NAME, ws, { hidden: true });
}

// ===== Console report =====
function printReport(players, sim, { lastYear, priorYear }) {
  const yy = (y) => String(y).slice(-2);
  const { myDraftLog, lineup, remaining } = sim;

  const flagLine = (p) => "  " + p.name.padEnd(28) + ` ${lastYear}:` + p.gamesLast + `g  ${priorYear}:` + p.gamesPrior + "g  blend:" + p.blend;
  console.log("=== PLAYER FLAGS ===");
  console.log(`\nBOUNCE BACK candidates (${priorYear} significantly better than ${lastYear}):`);
  players.filter(p => p.flag === "BOUNCE BACK").forEach(p => console.log(flagLine(p)));
  console.log(`\nINJURY RISK (fewer ${lastYear} games, may regress):`);
  players.filter(p => p.flag === "INJURY RISK").forEach(p => console.log(flagLine(p)));
  console.log("");

  console.log("Your picks: " + sim.myPickNums.join(", "));
  console.log("");

  console.log(`=== YOUR OPTIMAL 18-PLAYER DRAFT (Blended ${priorYear}+${lastYear}) ===\n`);
  console.log("Pick | Rd | Player                    | Team | Position       | Score | Blend     | Flag          | All Position Scores");
  console.log("-".repeat(160));

  myDraftLog.forEach((d, i) => {
    const allStr = POS_LIST.map(p => POS_SHORT[p] + ":" + d.allScores[p]).join("  ");
    const phase = i < 6 ? "STARTER" : i < 9 ? "CORE" : i < 14 ? "DEPTH" : "SQUAD";
    console.log(
      String(d.pick).padStart(4) + " | " + String(d.round).padStart(2) + " | " +
      d.player.padEnd(25) + " | " + d.team.padEnd(4) + " | " +
      d.pos.padEnd(14) + " | " + String(d.posScore).padStart(5) + " | " +
      d.blend.padEnd(9) + " | " + (d.flag || "-").padEnd(13) + " | " + allStr + "  " + phase
    );
  });

  console.log("\n=== POSITION COVERAGE ===");
  for (const posName of POS_LIST) {
    const posPlayers = myDraftLog.filter(d => d.pos === posName);
    console.log("\n  " + posName + " (" + posPlayers.length + " players):");
    posPlayers.forEach(d => {
      const flagStr = d.flag ? " [" + d.flag + "]" : "";
      console.log("    " + d.player.padEnd(25) + " " + d.posScore + ` avg (${yy(lastYear)}g:` + d.gamesLast + ` ${yy(priorYear)}g:` + d.gamesPrior + ")" + flagStr);
    });
  }

  console.log("\n=== OPTIMAL STARTING LINEUP ===\n");
  for (const posName of POS_LIST) {
    const p = lineup[posName];
    if (p) {
      const flagStr = p.flag ? " [" + p.flag + "]" : "";
      console.log("  " + posName.padEnd(14) + ": " + p.player.padEnd(25) + " -> " + p.allScores[posName] + " pts/game" + flagStr);
    }
  }
  console.log("  ---");
  if (remaining.length > 0) {
    console.log("  " + "Bench".padEnd(14) + ": " + remaining[0].player.padEnd(25) + " -> " + remaining[0].pos + " (" + remaining[0].posScore + ")");
  }
  if (remaining.length > 1) {
    console.log("  " + "Reserve A".padEnd(14) + ": " + remaining[1].player.padEnd(25) + " -> covers FF/TF/RUC");
  }
  if (remaining.length > 2) {
    console.log("  " + "Reserve B".padEnd(14) + ": " + remaining[2].player.padEnd(25) + " -> covers OFF/MID/TAK");
  }
  console.log("\n  Projected starting score: ~" + Math.round(sim.totalLineupScore) + " pts/week (before bench subs & tipping)");

  console.log("\n=== FIRST 3 ROUNDS - EXPECTED BOARD ===\n");
  for (const b of expectedBoard(players, sim, 24)) {
    const who = b.mine ? " >>> YOU  : " : "  User " + b.userId + " : ";
    console.log("  Pick " + String(b.pick).padStart(2) + " Rd " + b.round + who + b.player.padEnd(25) + " " + b.pos.padEnd(14) + " " + b.score);
  }
}

// ===== MongoDB (thin IO) =====
async function loadInputs(db, year) {
  const lastYear = year - 1;
  const priorYear = year - 2;
  const projection = { _id: 0, player_name: 1, round: 1, timeOnGroundPercentage: 1,
    kicks: 1, handballs: 1, marks: 1, tackles: 1, hitouts: 1, goals: 1, behinds: 1 };
  const [lastRows, priorRows, playerDocs, standingsDoc] = await Promise.all([
    db.collection(`${lastYear}_game_results`).find({}, { projection }).toArray(),
    db.collection(`${priorYear}_game_results`).find({}, { projection }).toArray(),
    db.collection(`${year}_players`).find({}, { projection: { _id: 0, player_name: 1, team_name: 1 } }).toArray(),
    db.collection(`${lastYear}_final_standings`).findOne({ year: lastYear }).catch((e) => {
      console.warn(`⚠ Could not read ${lastYear}_final_standings (${e.message}).`);
      return null;
    }),
  ]);
  if (lastRows.length === 0) {
    throw new Error(`No stats in ${lastYear}_game_results — nothing to rank players on.`);
  }
  if (playerDocs.length === 0) {
    throw new Error(`${year}_players is empty — run: node update-player-list.js --year=${year}`);
  }
  if (priorRows.length === 0) {
    console.log(`(no ${priorYear}_game_results — ranking on ${lastYear} alone)`);
  }
  return { lastRows, priorRows, playerDocs, standingsDoc };
}

async function main() {
  require("dotenv").config({ path: ".env.local" });
  const { MongoClient } = require("mongodb");

  const YEAR = CURRENT_YEAR;
  const LAST_YEAR = YEAR - 1;
  const PRIOR_YEAR = YEAR - 2;
  const years = { year: YEAR, lastYear: LAST_YEAR, priorYear: PRIOR_YEAR };

  console.log(`DuzzaTip ${YEAR} snake draft simulation — ranking on ${LAST_YEAR} + ${PRIOR_YEAR} stats\n`);
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not set (.env.local)");
  const client = new MongoClient(process.env.MONGODB_URI, {
    serverApi: { version: "1", strict: true, deprecationErrors: true },
    connectTimeoutMS: 10000,
  });

  let inputs;
  try {
    await client.connect();
    inputs = await loadInputs(client.db("afl_database"), YEAR);
  } finally {
    await client.close();
  }

  const { order, fromStandings } = draftOrderFromStandings(inputs.standingsDoc, FALLBACK_DRAFT_ORDER);
  if (fromStandings) {
    console.log(`Draft order from ${LAST_YEAR} final standings: ${order.join(", ")}\n`);
  } else {
    console.warn("!".repeat(78));
    console.warn(`⚠ No ${LAST_YEAR}_final_standings saved — using the FALLBACK order ${order.join(", ")}.`);
    console.warn(`  This simulation is only as good as that order. Save the real one first:`);
    console.warn(`  app → Past Seasons → ${LAST_YEAR} → Season Ladder → "Save Draft Order".`);
    console.warn("!".repeat(78) + "\n");
  }

  const players = buildPlayers({ ...inputs, lastYear: LAST_YEAR, priorYear: PRIOR_YEAR });
  const sim = simulateDraft(players, order, MY_USER);
  printReport(players, sim, years);

  const file = outputFile(YEAR);
  const wb = fs.existsSync(file) ? XLSX.readFile(file) : XLSX.utils.book_new();
  addPlanSheet(wb, buildPlanSheetRows(players, sim, years));
  XLSX.writeFile(wb, file);
  console.log(`\n\nDraft plan saved to sheet "${SHEET_NAME}" of ${path.relative(process.cwd(), file)}`);
}

if (require.main === module) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}

module.exports = { POSITIONS, POS_CAPS, buildPlayers, simulateDraft, buildPlanSheetRows, addPlanSheet };
