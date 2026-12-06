const {
  gamesByPlayer, buildDraftPlayers, teamByeRounds,
  seasonProfiles, draftOrderFromStandings, snakePicks, upsertSheet,
} = require('../src/app/lib/draftData');
const { findTeamSlug } = require('../src/app/lib/lockoutShared');

const row = (player_name, round, stats = {}, extra = {}) => ({
  player_name, round, kicks: 0, handballs: 0, marks: 0, tackles: 0, hitouts: 0, goals: 0, behinds: 0, ...stats, ...extra,
});
const POSITIONS = {
  'Full Forward': (s) => s.goals * 9 + s.behinds,
  'Tackler': (s) => s.tackles * 4 + s.handballs,
};

describe('gamesByPlayer', () => {
  test('drops Opening Round, sub-affected games and duplicate rows', () => {
    const games = gamesByPlayer([
      row('A', 0, { goals: 9 }),                                   // Opening Round / pre-season
      row('A', 1, { goals: 2 }),
      row('A', 1, { goals: 2 }),                                   // duplicate row
      row('A', 2, { goals: 0 }, { timeOnGroundPercentage: 22 }),   // subbed out early
      row('A', 3, { goals: 4 }, { timeOnGroundPercentage: 85 }),
      row('A', 4, { goals: 1 }, { timeOnGroundPercentage: 0 }),    // TOG not recorded → kept
    ]);
    expect(games.A.map(g => g.goals)).toEqual([2, 4, 1]);
  });

  test('copes with nothing', () => {
    expect(gamesByPlayer(undefined)).toEqual({});
    expect(gamesByPlayer([])).toEqual({});
  });
});

describe('buildDraftPlayers', () => {
  const season = (name, n, stats) => Array.from({ length: n }, (_, i) => row(name, i + 1, stats));
  const build = (lastRows, priorRows, available) => buildDraftPlayers({
    lastGames: gamesByPlayer(lastRows), priorGames: gamesByPlayer(priorRows),
    available: new Map(available), positions: POSITIONS, lastYear: 2026, priorYear: 2025,
  });

  test('blends 60/40 last/prior season and labels the years it used', () => {
    const [p] = build(season('A', 20, { goals: 2 }), season('A', 20, { goals: 1 }), [['A', 'GEE']]);
    expect(p.blend).toBe('60/40');
    expect(p.posScores['Full Forward']).toBe(14.4); // (2*0.6 + 1*0.4) * 9
    expect(p.posScoresLast['Full Forward']).toBe(18);
    expect(p.posScoresPrior['Full Forward']).toBe(9);
    expect(p).toMatchObject({ team: 'GEE', gamesLast: 20, gamesPrior: 20, bestPos: 'Full Forward' });
  });

  test('leans on the prior season when last season is a thin sample', () => {
    const [p] = build(season('A', 4, { goals: 2 }), season('A', 20, { goals: 1 }), [['A', 'GEE']]);
    expect(p.blend).toBe('40/60');
  });

  test('uses one season alone when that is all there is', () => {
    const players = build(
      [...season('Rookie', 12, { tackles: 5 })],
      [...season('Returner', 12, { tackles: 5 })],
      [['Rookie', 'SYD'], ['Returner', 'SYD']],
    );
    expect(players.find(p => p.name === 'Rookie').blend).toBe('2026 only');
    expect(players.find(p => p.name === 'Returner').blend).toBe('2025 only');
  });

  test('only players on THIS season\'s list, with enough games, are draftable', () => {
    const players = build(
      [...season('Retired', 20, { goals: 3 }), ...season('Fringe', 2, { goals: 3 }), ...season('Star', 20, { goals: 3 })],
      [],
      [['Fringe', 'COL'], ['Star', 'COL']],
    );
    expect(players.map(p => p.name)).toEqual(['Star']);
  });

  test('flags bounce-back and injury-risk candidates', () => {
    const players = build(
      [...season('Bounce', 18, { goals: 1 }), ...season('Risk', 8, { goals: 4 })],
      [...season('Bounce', 18, { goals: 3 }), ...season('Risk', 18, { goals: 1 })],
      [['Bounce', 'ADE'], ['Risk', 'ADE']],
    );
    expect(players.find(p => p.name === 'Bounce').flag).toBe('BOUNCE BACK');
    expect(players.find(p => p.name === 'Risk').flag).toBe('INJURY RISK');
  });
});

describe('teamByeRounds', () => {
  test('2026: reproduces the bye table that used to be typed in by hand', () => {
    const { byTeam, rounds } = teamByeRounds(require('../public/afl-2026.json'));
    const midSeason = (abbr) => byTeam[findTeamSlug(abbr)].filter(r => r >= 12);
    const expected = {
      ADE: 12, GCS: 12, NTH: 12, PTA: 12,
      GWS: 13, RIC: 13,
      CAR: 14, COL: 14, FRE: 14, HAW: 14,
      BRL: 15, ESS: 15, SYD: 15, WCE: 15,
      GEE: 16, MEL: 16, STK: 16, WBD: 16,
    };
    for (const [abbr, round] of Object.entries(expected)) expect(midSeason(abbr)).toEqual([round]);
    expect(rounds.filter(r => r >= 12)).toEqual([12, 13, 14, 15, 16]);
  });

  test('2027: every club gets exactly one bye, in rounds 11–15, with no hand editing', () => {
    const { byTeam, rounds } = teamByeRounds(require('../public/afl-2027.json'));
    expect(Object.keys(byTeam)).toHaveLength(18);
    expect(rounds).toEqual([11, 12, 13, 14, 15]);
    for (const byes of Object.values(byTeam)) expect(byes).toHaveLength(1);
  });

  test('finals rounds and the Opening Round are not byes', () => {
    const { rounds } = teamByeRounds(require('../public/afl-2026.json'));
    expect(rounds).not.toContain(0);
    expect(Math.max(...rounds)).toBeLessThanOrEqual(24);
  });
});

describe('seasonProfiles', () => {
  test('scores each game, then reports avg / max / min / total per position', () => {
    const [p] = seasonProfiles([
      row('A', 1, { goals: 1, behinds: 1, tackles: 2 }),
      row('A', 2, { goals: 3, tackles: 4 }),
      row('A', 3, { goals: 0, behinds: 2, tackles: 6, handballs: 3 }),
    ], POSITIONS);
    expect(p.posScores['Full Forward']).toEqual({ avg: 13, max: 27, min: 2, total: 39 }); // 10, 27, 2
    expect(p.posScores.Tackler).toEqual({ avg: 17, max: 27, min: 8, total: 51 });          // 8, 16, 27
    expect(p).toMatchObject({ name: 'A', games: 3, bestPos: 'Tackler', bestAvg: 17 });
    expect(p.avgStats).toMatchObject({ goals: 1.3, behinds: 1, tackles: 4, handballs: 1, disposals: 1 });
  });

  test('per-game scoring applies formula caps per game, not to the average', () => {
    const capped = { Mid: (s) => Math.min(s.kicks, 30) + Math.max(0, s.kicks - 30) * 3 };
    const [p] = seasonProfiles([row('A', 1, { kicks: 40 }), row('A', 2, { kicks: 20 }), row('A', 3, { kicks: 30 })], capped);
    expect(p.posScores.Mid).toEqual({ avg: 36.7, max: 60, min: 20, total: 110 }); // the 30-kick average alone would score 30
  });

  test('club, AFL position, TOG and fantasy points come from the rows when recorded', () => {
    const [p] = seasonProfiles([
      row('A', 1, { goals: 1 }, { team_name: 'Old Club', startingPosition: 'FF', timeOnGroundPercentage: 80, dreamTeamPoints: 90 }),
      row('A', 5, { goals: 1 }, { team_name: 'New Club', startingPosition: 'CHF', timeOnGroundPercentage: 90, dreamTeamPoints: 70 }),
      row('A', 3, { goals: 1 }, { team_name: 'Old Club', startingPosition: 'FF' }),
    ], POSITIONS);
    expect(p).toMatchObject({ team: 'New Club', aflPos: 'FF' });
    expect(p.avgStats).toMatchObject({ tog: 85, fantasyPts: 80 });

    const [bare] = seasonProfiles([row('B', 1), row('B', 2), row('B', 3)], POSITIONS);
    expect(bare).toMatchObject({ team: '', aflPos: '' });
    expect(bare.avgStats).toMatchObject({ tog: null, fantasyPts: null });
  });

  test('same game filter as gamesByPlayer, a minimum-games cut, best player first', () => {
    const profiles = seasonProfiles([
      row('Sub', 0, { goals: 9 }), row('Sub', 1, { goals: 1 }), row('Sub', 2, { goals: 1 }),
      row('Sub', 3, { goals: 1 }, { timeOnGroundPercentage: 10 }),
      row('Ok', 1, { goals: 1 }), row('Ok', 2, { goals: 1 }), row('Ok', 3, { goals: 1 }),
      row('Star', 1, { goals: 5 }), row('Star', 2, { goals: 5 }), row('Star', 3, { goals: 5 }),
    ], POSITIONS);
    expect(profiles.map(p => p.name)).toEqual(['Star', 'Ok']);
    expect(seasonProfiles([row('One', 1)], POSITIONS, { minGames: 1 })).toHaveLength(1);
    expect(seasonProfiles(undefined, POSITIONS)).toEqual([]);
  });
});

describe('draftOrderFromStandings / snakePicks', () => {
  const fallback = [6, 4, 7, 8, 1, 3, 2, 5];

  test('reads the order off a saved final-standings doc', () => {
    const doc = { year: 2026, standings: [3, 1, 2, 8, 7, 6, 5, 4].map(userId => ({ userId })) };
    expect(draftOrderFromStandings(doc, fallback)).toEqual({ order: [3, 1, 2, 8, 7, 6, 5, 4], fromStandings: true });
  });

  test('falls back (and says so) when the standings are missing or incomplete', () => {
    for (const doc of [null, undefined, {}, { standings: [{ userId: 1 }] }, { standings: Array(8).fill({}) }]) {
      expect(draftOrderFromStandings(doc, fallback)).toEqual({ order: fallback, fromStandings: false });
    }
  });

  test('snake order reverses every second round', () => {
    const picks = snakePicks([1, 2, 3], 3);
    expect(picks.map(p => p.userId)).toEqual([1, 2, 3, 3, 2, 1, 1, 2, 3]);
    expect(picks[4]).toEqual({ pick: 5, round: 2, userId: 2 });
    expect(snakePicks(fallback)).toHaveLength(144);
  });
});

describe('upsertSheet', () => {
  test('adds, replaces in place of the old one, and never hides the only visible sheet', () => {
    const wb = { SheetNames: [], Sheets: {} };
    upsertSheet(wb, 'Plan', { v: 1 }, { hidden: true });
    expect(wb.Workbook.Sheets).toEqual([{ Hidden: 0 }]);          // alone → stays visible
    upsertSheet(wb, 'Board', { v: 2 });
    upsertSheet(wb, 'Plan', { v: 3 }, { hidden: true });           // re-run
    expect(wb.SheetNames).toEqual(['Board', 'Plan']);
    expect(wb.Sheets.Plan).toEqual({ v: 3 });
    expect(wb.Workbook.Sheets).toEqual([{ Hidden: 0 }, { Hidden: 1 }]);
  });
});

// End-to-end smoke test of the two pre-draft scripts without MongoDB: fake
// `<year>_game_results` / `<year>_players` rows in, a real .xlsx out and back.
describe('pre-draft scripts on fake data (draft for 2031)', () => {
  const XLSX = require('xlsx');
  const sim = require('../simulate-draft');
  const guide = require('../generate-draft-guide');
  const years = { year: 2031, lastYear: 2030, priorYear: 2029 };

  // 160 players in six archetypes, each one slightly worse than the last.
  const ARCHETYPES = [
    { goals: 3, behinds: 2 }, { kicks: 16, handballs: 14 }, { goals: 1, kicks: 18 },
    { goals: 2, marks: 7 }, { tackles: 7, handballs: 10 }, { hitouts: 30, marks: 3 },
  ];
  const names = Array.from({ length: 160 }, (_, i) => `Player ${String(i).padStart(3, '0')}`);
  const seasonRows = (scale) => names.flatMap((name, i) => {
    const base = ARCHETYPES[i % 6];
    const stats = Object.fromEntries(Object.entries(base).map(([k, v]) => [k, Math.max(0, Math.round(v * scale - i / 40))]));
    return Array.from({ length: 12 }, (_, r) => row(name, r + 1, stats, {
      team_name: 'Fake Club', timeOnGroundPercentage: 80, dreamTeamPoints: 60 + (i % 30),
    }));
  });
  const inputs = {
    lastRows: seasonRows(1),
    priorRows: seasonRows(0.9),
    playerDocs: [...names.map(n => ({ player_name: n, team_name: 'FAK' })), { player_name: 'No Stats', team_name: 'FAK' }],
  };
  const roundTrip = (wb) => XLSX.read(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), { type: 'buffer' });
  const cells = (wb, name) => XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '' });

  test('simulate-draft: 18 picks inside the position caps, a full lineup, year-labelled sheet', () => {
    const players = sim.buildPlayers({ ...inputs, lastYear: 2030, priorYear: 2029 });
    expect(players).toHaveLength(160);
    const order = [3, 1, 2, 8, 7, 6, 5, 4];
    const result = sim.simulateDraft(players, order, 4);

    expect(result.myPickNums).toEqual(result.allPicks.filter(p => p.userId === 4).map(p => p.pick));
    expect(result.myPickNums.slice(0, 2)).toEqual([8, 9]);       // last in the order → the turn
    expect(result.myDraftLog).toHaveLength(18);
    expect(new Set(result.myDraftLog.map(d => d.player)).size).toBe(18);
    for (const [pos, cap] of Object.entries(sim.POS_CAPS)) {
      const n = result.myDraftLog.filter(d => d.pos === pos).length;
      expect(n).toBeGreaterThanOrEqual(1);
      expect(n).toBeLessThanOrEqual(cap);
    }
    expect(Object.keys(result.lineup).sort()).toEqual(Object.keys(sim.POSITIONS).sort());
    expect(result.totalLineupScore).toBeGreaterThan(0);

    const wb = roundTrip(sim.addPlanSheet(XLSX.utils.book_new(), sim.buildPlanSheetRows(players, result, years)));
    const rows = cells(wb, 'DT-My Draft Plan');
    expect(rows[0][0]).toBe('DUZZATIP 2031 SNAKE DRAFT - BLENDED 2029+2030 SCORING');
    expect(rows[1][0]).toBe('Draft Order: [3, 1, 2, 8, 7, 6, 5, 4]');
    expect(rows[6].slice(6, 8)).toEqual(['2030 Games', '2029 Games']);
    expect(rows[7].slice(0, 3)).toEqual([8, 1, result.myDraftLog[0].player]);
    expect(JSON.stringify(rows)).not.toMatch(/202[4-6]/);
  });

  test('generate-draft-guide: all nine sheets, year-labelled, pool-filtered', () => {
    const playerScores = guide.buildGuidePlayers({ ...inputs, lastRows: [...inputs.lastRows, ...Array.from({ length: 5 }, (_, r) => row('Retired', r + 1, { goals: 9 }))] });
    expect(playerScores).toHaveLength(160);                       // not Retired (off the list), not No Stats
    const sheets = guide.buildGuideSheets(playerScores, years);
    const wb = roundTrip(guide.addGuideSheets(XLSX.utils.book_new(), sheets));
    expect(wb.SheetNames).toEqual(['DT Draft Board', 'DT-FF', 'DT-MID', 'DT-OFF', 'DT-TF', 'DT-TAK', 'DT-RUC', 'DT-Dual Value', 'DT-Strategy']);

    const board = cells(wb, 'DT Draft Board');
    expect(board).toHaveLength(161);
    expect(board[0]).toEqual(expect.arrayContaining(['Team 2031', 'Team 2030', '2030 Games', 'Fantasy Avg 2030', 'Fantasy Avg 2029']));
    expect(board[0]).toHaveLength(board[1].length);
    const col = (h) => board[0].indexOf(h);
    expect(board[1][col('Team 2031')]).toBe('FAK');
    expect(board[1][col('Team 2030')]).toBe('Fake Club');
    expect(board[1][col('Best DT Avg')]).toBeGreaterThanOrEqual(board[2][col('Best DT Avg')]);
    expect(typeof board[1][col('Fantasy Avg 2029')]).toBe('number');

    const ff = cells(wb, 'DT-FF');
    expect(ff).toHaveLength(101);                                  // header + top 100
    expect(ff[0].slice(5, 8)).toEqual(['Full Forward Avg', 'Full Forward Max', 'Full Forward Min']);
    expect(ff[1][5]).toBe(29);                                     // Player 000: 3 goals, 2 behinds every game
    expect(cells(wb, 'DT-Strategy')[1].slice(0, 2)).toEqual(['Top Full Forward', 'MUST DRAFT']);
    expect(JSON.stringify(sheets)).not.toMatch(/202[4-6]/);
  });

  test('both scripts share one workbook; the plan tab is hidden beside the guide', () => {
    const players = sim.buildPlayers({ ...inputs, lastYear: 2030, priorYear: 2029 });
    const result = sim.simulateDraft(players, [6, 4, 7, 8, 1, 3, 2, 5], 4);
    const wb = XLSX.utils.book_new();
    sim.addPlanSheet(wb, sim.buildPlanSheetRows(players, result, years));                 // plan first…
    guide.addGuideSheets(wb, guide.buildGuideSheets(guide.buildGuidePlayers(inputs), years));
    sim.addPlanSheet(wb, sim.buildPlanSheetRows(players, result, years));                 // …and re-run
    const back = roundTrip(wb);
    expect(back.SheetNames).toHaveLength(10);
    expect(back.SheetNames[9]).toBe('DT-My Draft Plan');
    expect(back.Workbook.Sheets.map(s => s.Hidden)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  });
});
