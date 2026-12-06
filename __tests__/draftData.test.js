const { gamesByPlayer, buildDraftPlayers, teamByeRounds } = require('../src/app/lib/draftData');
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
