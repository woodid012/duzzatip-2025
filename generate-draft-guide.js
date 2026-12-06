#!/usr/bin/env node
/**
 * DuzzaTip Draft Guide Generator (any season — see src/app/lib/season.js)
 * Run: npm run draft:guide               (or: node generate-draft-guide.js)
 *      npm run draft:guide -- --year=2027
 *
 * Scores every game of LAST season with the DuzzaTip position formulas,
 * keeps the players on THIS season's list, and writes the draft-guide sheets
 * (DT Draft Board, one per position, DT-Dual Value, DT-Strategy) into
 * ./public/draft-guide-<year>.xlsx. The workbook is created if it is not
 * there; on a re-run only these sheets are replaced.
 *
 * Nothing to edit for a new year. Reads from MongoDB (afl_database):
 *   <year-1>_game_results   per-game stats (the season being scored)
 *   <year-2>_game_results   only for the prior-season fantasy average column
 *   <year>_players          the draftable pool
 *
 * The salary / ownership / DFS-position columns of the 2026 edition came from a
 * hand-downloaded third-party spreadsheet and are gone; the fantasy averages
 * are now the AFL's own dreamTeamPoints from game_results.
 */

const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const { CURRENT_YEAR } = require('./src/app/lib/season');
const { seasonProfiles, upsertSheet } = require('./src/app/lib/draftData');

// ===== DuzzaTip Scoring Formulas =====
const POSITION_FORMULAS = {
  'Full Forward': (s) => s.goals * 9 + s.behinds,
  'Midfielder': (s) => {
    const disposals = s.kicks + s.handballs;
    const base = Math.min(disposals, 30);
    const extra = Math.max(0, disposals - 30);
    return base + extra * 3;
  },
  'Offensive': (s) => s.goals * 7 + s.kicks,
  'Tall Forward': (s) => s.goals * 6 + s.marks * 2,
  'Tackler': (s) => s.tackles * 4 + s.handballs,
  'Ruck': (s) => {
    const total = s.hitouts + s.marks;
    if (total <= 18) return total;
    const regularMarks = Math.max(0, 18 - s.hitouts);
    const bonusMarks = s.marks - regularMarks;
    return s.hitouts + regularMarks + bonusMarks * 3;
  }
};
const POS_NAMES = Object.keys(POSITION_FORMULAS);
const POS_SHEET = {
  'Full Forward': 'DT-FF', 'Midfielder': 'DT-MID', 'Offensive': 'DT-OFF',
  'Tall Forward': 'DT-TF', 'Tackler': 'DT-TAK', 'Ruck': 'DT-RUC',
};

const outputFile = (year) => path.join(__dirname, 'public', `draft-guide-${year}.xlsx`);
const blank = (v) => (v === null || v === undefined ? '' : v);
const widths = (...w) => w.map(wch => ({ wch }));

// ===== Score the players (pure) =====
// lastRows / priorRows: `<year>_game_results` docs; playerDocs: `<year>_players`
// docs { player_name, team_name }. Returns last season's profiles for players
// on this season's list, best position average first.
function buildGuidePlayers({ lastRows, priorRows, playerDocs }) {
  const available = new Map();
  for (const d of playerDocs || []) {
    if (d.player_name && d.team_name) available.set(d.player_name.trim(), d.team_name.trim());
  }
  const priorFantasy = new Map(
    seasonProfiles(priorRows, POSITION_FORMULAS, { minGames: 1 }).map(p => [p.name, p.avgStats.fantasyPts])
  );
  // Need at least 3 games for a meaningful average (seasonProfiles default).
  return seasonProfiles(lastRows, POSITION_FORMULAS)
    .filter(p => available.has(p.name))
    .map(p => ({
      ...p,
      teamNow: available.get(p.name),
      teamLast: p.team,
      fantasyPrior: priorFantasy.get(p.name) ?? null,
    }));
}

// ===== Build the sheets (pure) =====
// Returns [{ name, rows, cols }] in workbook order.
function buildGuideSheets(playerScores, { year, lastYear, priorYear }) {
  const sheets = [];
  const posAvgs = (p) => POS_NAMES.map(pos => p.posScores[pos].avg);
  const rawStats = (p) => [
    p.avgStats.kicks, p.avgStats.handballs, p.avgStats.marks, p.avgStats.tackles,
    p.avgStats.hitouts, p.avgStats.goals, p.avgStats.behinds,
  ];
  const byPos = (posName) => [...playerScores].sort((a, b) => b.posScores[posName].avg - a.posScores[posName].avg);

  // --- OVERALL DRAFT BOARD (sorted by best DuzzaTip score) ---
  const overallData = [[
    'Rank', 'Player', `Team ${year}`, `Team ${lastYear}`, `${lastYear} Games`, 'AFL Pos',
    'Best DT Position', 'Best DT Avg',
    'FF Avg', 'MID Avg', 'OFF Avg', 'TF Avg', 'TAK Avg', 'RUC Avg',
    'Avg Kicks', 'Avg HB', 'Avg Marks', 'Avg Tackles', 'Avg HO', 'Avg Goals', 'Avg Behinds',
    'Avg Disposals', 'Avg TOG%', `Fantasy Avg ${lastYear}`, `Fantasy Avg ${priorYear}`
  ]];
  playerScores.forEach((p, i) => {
    overallData.push([
      i + 1, p.name, p.teamNow, p.teamLast, p.games, p.aflPos,
      p.bestPos, p.bestAvg,
      ...posAvgs(p),
      ...rawStats(p),
      p.avgStats.disposals, blank(p.avgStats.tog), blank(p.avgStats.fantasyPts), blank(p.fantasyPrior)
    ]);
  });
  sheets.push({
    name: 'DT Draft Board', rows: overallData,
    cols: widths(5, 25, 6, 22, 6, 8, 15, 10, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 10, 8, 12, 12),
  });

  // --- Per-position sheets (top 100) ---
  for (const posName of POS_NAMES) {
    const data = [[
      'Rank', 'Player', `Team ${year}`, `${lastYear} Games`, 'AFL Pos',
      `${posName} Avg`, `${posName} Max`, `${posName} Min`,
      'Best DT Pos', 'Best DT Avg',
      'Avg Kicks', 'Avg HB', 'Avg Marks', 'Avg Tackles', 'Avg HO', 'Avg Goals', 'Avg Behinds',
      `Fantasy Avg ${lastYear}`, `Fantasy Avg ${priorYear}`
    ]];
    byPos(posName).slice(0, 100).forEach((p, i) => {
      data.push([
        i + 1, p.name, p.teamNow, p.games, p.aflPos,
        p.posScores[posName].avg, p.posScores[posName].max, p.posScores[posName].min,
        p.bestPos, p.bestAvg,
        ...rawStats(p),
        blank(p.avgStats.fantasyPts), blank(p.fantasyPrior)
      ]);
    });
    sheets.push({
      name: POS_SHEET[posName], rows: data,
      cols: widths(5, 25, 6, 6, 8, 10, 8, 8, 15, 10, 8, 8, 8, 8, 8, 8, 8, 12, 12),
    });
  }

  // --- DUAL POSITION VALUE (players who score well in 2+ positions) ---
  const dualData = [[
    'Rank', 'Player', `Team ${year}`, `${lastYear} Games`,
    'Pos 1', 'Pos 1 Avg', 'Pos 2', 'Pos 2 Avg', 'Combined Value',
    'FF', 'MID', 'OFF', 'TF', 'TAK', 'RUC'
  ]];
  const dualPlayers = playerScores.map(p => {
    const sortedPos = Object.entries(p.posScores).sort((a, b) => b[1].avg - a[1].avg);
    return { ...p, pos1: sortedPos[0], pos2: sortedPos[1], combinedValue: sortedPos[0][1].avg + sortedPos[1][1].avg };
  }).sort((a, b) => b.combinedValue - a.combinedValue);
  dualPlayers.slice(0, 100).forEach((p, i) => {
    dualData.push([
      i + 1, p.name, p.teamNow, p.games,
      p.pos1[0], p.pos1[1].avg,
      p.pos2[0], p.pos2[1].avg,
      Math.round(p.combinedValue * 10) / 10,
      ...posAvgs(p)
    ]);
  });
  sheets.push({
    name: 'DT-Dual Value', rows: dualData,
    cols: widths(5, 25, 6, 6, 15, 10, 15, 10, 12, 8, 8, 8, 8, 8, 8),
  });

  // --- DRAFT STRATEGY GUIDE ---
  const stratData = [['Category', 'Recommendation', 'Player', 'Team', 'DT Avg', 'Notes']];

  // Top pick per position
  for (const posName of POS_NAMES) {
    byPos(posName).slice(0, 3).forEach((p, i) => {
      stratData.push([
        `Top ${posName}`,
        i === 0 ? 'MUST DRAFT' : i === 1 ? 'HIGH VALUE' : 'STRONG PICK',
        p.name,
        p.teamNow,
        p.posScores[posName].avg,
        `${p.games} games, Best pos: ${p.bestPos} (${p.bestAvg})`
      ]);
    });
    stratData.push(['', '', '', '', '', '']); // spacer
  }

  // Versatile players (well above the pool average in 3+ positions)
  stratData.push(['', '', '', '', '', '']);
  stratData.push(['VERSATILE PICKS', 'Players scoring well in multiple DuzzaTip positions', '', '', '', '']);

  const positionAverages = {};
  for (const posName of POS_NAMES) {
    const allScores = playerScores.map(p => p.posScores[posName].avg);
    positionAverages[posName] = allScores.reduce((a, b) => a + b, 0) / allScores.length;
  }
  const goodAt = (p) => Object.entries(p.posScores)
    .filter(([posName, scores]) => scores.avg > positionAverages[posName] * 1.5);
  playerScores.filter(p => goodAt(p).length >= 3).slice(0, 15).forEach(p => {
    stratData.push([
      'Versatile',
      'FLEX VALUE',
      p.name,
      p.teamNow,
      p.bestAvg,
      goodAt(p).map(([posName, scores]) => `${posName}: ${scores.avg}`).join(', ')
    ]);
  });
  sheets.push({ name: 'DT-Strategy', rows: stratData, cols: widths(18, 15, 25, 6, 8, 60) });

  return sheets;
}

// Add (or replace) the guide sheets in a workbook object.
function addGuideSheets(wb, sheets) {
  for (const { name, rows, cols } of sheets) {
    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = cols;
    upsertSheet(wb, name, ws);
  }
  return wb;
}

// ===== Console report =====
function printReport(playerScores, sheets) {
  console.log('=== DRAFT GUIDE GENERATED ===');
  console.log(`Total players analysed: ${playerScores.length}`);
  console.log(`Sheets written: ${sheets.map(s => s.name).join(', ')}`);
  console.log('');
  console.log('=== TOP 20 OVERALL (by best position score) ===');
  playerScores.slice(0, 20).forEach((p, i) => {
    console.log(`${i+1}. ${p.name} (${p.teamNow}) - ${p.bestPos}: ${p.bestAvg} | FF:${p.posScores['Full Forward'].avg} MID:${p.posScores['Midfielder'].avg} OFF:${p.posScores['Offensive'].avg} TF:${p.posScores['Tall Forward'].avg} TAK:${p.posScores['Tackler'].avg} RUC:${p.posScores['Ruck'].avg}`);
  });

  console.log('');
  console.log('=== TOP 5 PER POSITION ===');
  for (const posName of POS_NAMES) {
    console.log(`\n--- ${posName} ---`);
    const sorted = [...playerScores].sort((a, b) => b.posScores[posName].avg - a.posScores[posName].avg);
    sorted.slice(0, 5).forEach((p, i) => {
      console.log(`  ${i+1}. ${p.name} (${p.teamNow}) - ${p.posScores[posName].avg} avg (max: ${p.posScores[posName].max})`);
    });
  }
}

// ===== MongoDB (thin IO) =====
async function loadInputs(db, year) {
  const lastYear = year - 1;
  const priorYear = year - 2;
  const projection = { _id: 0, player_name: 1, team_name: 1, round: 1, timeOnGroundPercentage: 1,
    dreamTeamPoints: 1, startingPosition: 1,
    kicks: 1, handballs: 1, marks: 1, tackles: 1, hitouts: 1, goals: 1, behinds: 1 };
  const [lastRows, priorRows, playerDocs] = await Promise.all([
    db.collection(`${lastYear}_game_results`).find({}, { projection }).toArray(),
    db.collection(`${priorYear}_game_results`).find({}, { projection }).toArray(),
    db.collection(`${year}_players`).find({}, { projection: { _id: 0, player_name: 1, team_name: 1 } }).toArray(),
  ]);
  if (lastRows.length === 0) {
    throw new Error(`No stats in ${lastYear}_game_results — nothing to rank players on.`);
  }
  if (playerDocs.length === 0) {
    throw new Error(`${year}_players is empty — run: node update-player-list.js --year=${year}`);
  }
  return { lastRows, priorRows, playerDocs };
}

async function main() {
  require('dotenv').config({ path: '.env.local' });
  const { MongoClient } = require('mongodb');

  const YEAR = CURRENT_YEAR;
  const LAST_YEAR = YEAR - 1;
  const PRIOR_YEAR = YEAR - 2;

  console.log(`DuzzaTip ${YEAR} draft guide — scoring ${LAST_YEAR} games\n`);
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set (.env.local)');
  const client = new MongoClient(process.env.MONGODB_URI, {
    serverApi: { version: '1', strict: true, deprecationErrors: true },
    connectTimeoutMS: 10000,
  });

  let inputs;
  try {
    await client.connect();
    inputs = await loadInputs(client.db('afl_database'), YEAR);
  } finally {
    await client.close();
  }

  const playerScores = buildGuidePlayers(inputs);
  if (playerScores.length === 0) {
    throw new Error(`No ${YEAR}_players name matches a player with 3+ games in ${LAST_YEAR}_game_results.`);
  }
  const sheets = buildGuideSheets(playerScores, { year: YEAR, lastYear: LAST_YEAR, priorYear: PRIOR_YEAR });

  const file = outputFile(YEAR);
  const wb = fs.existsSync(file) ? XLSX.readFile(file) : XLSX.utils.book_new();
  addGuideSheets(wb, sheets);
  XLSX.writeFile(wb, file);

  printReport(playerScores, sheets);
  console.log(`\nSaved ${path.relative(process.cwd(), file)}`);
}

if (require.main === module) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}

module.exports = { POSITION_FORMULAS, buildGuidePlayers, buildGuideSheets, addGuideSheets };
