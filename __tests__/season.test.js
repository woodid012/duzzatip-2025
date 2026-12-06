// The season module is the single source of "which year is it" — these tests
// pin the rollover behaviour so a new season needs no code change.

const ENV_KEYS = ['SEASON_YEAR', 'NEXT_PUBLIC_SEASON_YEAR'];
const savedEnv = {};
beforeEach(() => { for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  jest.useRealTimers();
  delete global.fetch;
});

function loadSeasonAt(isoNow, env = {}) {
  jest.resetModules();
  jest.useFakeTimers().setSystemTime(new Date(isoNow));
  Object.assign(process.env, env);
  return require('../src/app/lib/season');
}

describe('CURRENT_YEAR', () => {
  test('is the calendar year, with last season one behind', () => {
    const s = loadSeasonAt('2026-12-06T00:00:00Z');
    expect(s.CURRENT_YEAR).toBe(2026);
    expect(s.PREVIOUS_YEAR).toBe(2025);
  });

  test('rolls over at midnight 1 Jan MELBOURNE time, not UTC', () => {
    // 31 Dec 12:59 UTC = 31 Dec 23:59 AEDT → still the old season
    expect(loadSeasonAt('2026-12-31T12:59:00Z').CURRENT_YEAR).toBe(2026);
    // 31 Dec 13:00 UTC = 1 Jan 00:00 AEDT → the new season, everywhere at once
    const s = loadSeasonAt('2026-12-31T13:00:00Z');
    expect(s.CURRENT_YEAR).toBe(2027);
    expect(s.PREVIOUS_YEAR).toBe(2026);
  });

  test('SEASON_YEAR overrides the calendar (rehearse next season / hold the last one)', () => {
    expect(loadSeasonAt('2026-12-06T00:00:00Z', { SEASON_YEAR: '2027' }).CURRENT_YEAR).toBe(2027);
    expect(loadSeasonAt('2027-01-15T00:00:00Z', { SEASON_YEAR: '2026' }).CURRENT_YEAR).toBe(2026);
  });

  test('NEXT_PUBLIC_SEASON_YEAR wins over SEASON_YEAR so browser and server agree', () => {
    const s = loadSeasonAt('2026-12-06T00:00:00Z', { SEASON_YEAR: '2026', NEXT_PUBLIC_SEASON_YEAR: '2027' });
    expect(s.CURRENT_YEAR).toBe(2027);
  });

  test('a blank or junk override is ignored', () => {
    expect(loadSeasonAt('2026-12-06T00:00:00Z', { SEASON_YEAR: '' }).CURRENT_YEAR).toBe(2026);
    expect(loadSeasonAt('2026-12-06T00:00:00Z', { SEASON_YEAR: 'next' }).CURRENT_YEAR).toBe(2026);
    expect(loadSeasonAt('2026-12-06T00:00:00Z', { SEASON_YEAR: '1999' }).CURRENT_YEAR).toBe(2026);
  });

  test('--year=YYYY on the command line is understood (works on Windows too)', () => {
    const s = loadSeasonAt('2026-12-06T00:00:00Z');
    expect(s.argvSeasonYear(['node', 'x.js', '--dry-run', '--year=2027'])).toBe(2027);
    expect(s.argvSeasonYear(['node', 'x.js', '--years=2025,2026'])).toBeNull();
    expect(s.argvSeasonYear(['node', 'x.js'])).toBeNull();
    expect(s.argvSeasonYear(undefined)).toBeNull();
  });

  test('a --year that cannot be used is an error, never silently "this season"', () => {
    const s = loadSeasonAt('2026-12-06T00:00:00Z');
    expect(() => s.argvSeasonYear(['--year', '2027'])).toThrow(/--year=YYYY/);
    expect(() => s.argvSeasonYear(['--year=2024'])).toThrow(/--year=YYYY/);
    expect(() => s.argvSeasonYear(['--year=next'])).toThrow(/--year=YYYY/);
  });
});

describe('past seasons', () => {
  const s = require('../src/app/lib/season');

  test('last season joins the archive by itself when the year rolls', () => {
    expect(s.pastSeasons(2026)).toEqual([2025]);
    expect(s.pastSeasons(2027)).toEqual([2026, 2025]);
    expect(s.pastSeasons(s.FIRST_SEASON)).toEqual([]);
  });

  test('viewable seasons are first season..current', () => {
    expect(s.isViewableSeason(2025, 2027)).toBe(true);
    expect(s.isViewableSeason(2027, 2027)).toBe(true);
    expect(s.isViewableSeason(2028, 2027)).toBe(false);
    expect(s.isViewableSeason(2024, 2027)).toBe(false);
  });
});

describe('AFL comp season id', () => {
  const compSeasons = [
    { id: 110, name: '2028 Toyota AFL Premiership' },
    { id: 102, name: '2027 Toyota AFL Premiership' },
    { id: 85, name: '2026 Toyota AFL Premiership' },
    { id: 999, name: '2028 AFLW Season' },
  ];

  test('pinned seasons resolve with no network call', async () => {
    const s = loadSeasonAt('2026-12-06T00:00:00Z');
    global.fetch = jest.fn();
    await expect(s.resolveAflCompSeasonId(2026)).resolves.toBe(85);
    await expect(s.resolveAflCompSeasonId(2027)).resolves.toBe(102);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('picks the premiership for the year out of the AFL payload', () => {
    const s = require('../src/app/lib/season');
    expect(s.pickCompSeasonId(compSeasons, 2028)).toBe(110);
    expect(s.pickCompSeasonId(compSeasons, 2027)).toBe(102);
    expect(s.pickCompSeasonId(compSeasons, 2030)).toBeNull();
    expect(s.pickCompSeasonId(undefined, 2027)).toBeNull();
  });

  test('an un-pinned season is discovered from the AFL API once, then remembered', async () => {
    const s = loadSeasonAt('2026-12-06T00:00:00Z');
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ compSeasons }) });
    expect(s.knownAflCompSeasonId(2028)).toBeNull();
    await expect(s.resolveAflCompSeasonId(2028)).resolves.toBe(110);
    await expect(s.resolveAflCompSeasonId(2028)).resolves.toBe(110);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(s.knownAflCompSeasonId(2028)).toBe(110);
  });

  test('says exactly what to do when the AFL has not published the season', async () => {
    const s = loadSeasonAt('2026-12-06T00:00:00Z');
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ compSeasons }) });
    await expect(s.resolveAflCompSeasonId(2031)).rejects.toThrow(/No AFL comp season found for 2031.*season\.js/);
  });
});

describe('a brand-new season with no SEASONS entry still works end to end', () => {
  test('the AFL URL builders pick up the discovered id via getAFLToken', async () => {
    jest.resetModules();
    jest.useFakeTimers().setSystemTime(new Date('2028-03-01T00:00:00Z'));
    global.fetch = jest.fn(async (url) => String(url).includes('compseasons')
      ? { ok: true, json: async () => ({ compSeasons: [{ id: 110, name: '2028 Toyota AFL Premiership' }] }) }
      : { ok: true, json: async () => ({ token: 'tok' }) });
    const shared = require('../src/app/lib/lockoutShared');

    expect(() => shared.aflMatchesUrl(1)).toThrow(/not resolved yet/);
    await expect(shared.getAFLToken()).resolves.toBe('tok');
    expect(new URL(shared.aflMatchesUrl(1)).searchParams.get('compSeasonId')).toBe('110');
    expect(new URL(shared.aflSquadUrl(7)).searchParams.get('compSeasonId')).toBe('110');
  });
});

describe('Duzza Finals window', () => {
  const s = require('../src/app/lib/season');

  test('2026 keeps the dates it ran with', () => {
    const w = s.duzzaFinalsWindow(2026);
    expect(w.start).toBe(Date.UTC(2026, 7, 25));
    expect(w.end).toBe(Date.UTC(2026, 8, 30));
    expect(w.isDefault).toBe(false);
  });

  test('2027 runs a week later (no Opening Round, Grand Final in October)', () => {
    const w = s.duzzaFinalsWindow(2027);
    expect(w.start).toBe(Date.UTC(2027, 7, 31));
    expect(w.end).toBe(Date.UTC(2027, 9, 6));
  });

  test('a season with nothing configured gets a wide default in its own year', () => {
    const w = s.duzzaFinalsWindow(2031);
    expect(w.isDefault).toBe(true);
    expect(new Date(w.start).getUTCFullYear()).toBe(2031);
    expect(w.start).toBe(Date.UTC(2031, 7, 25));
    expect(w.end).toBe(Date.UTC(2031, 9, 7));
  });

  test('the landing page flips inside the window of the CURRENT season only', () => {
    jest.resetModules();
    jest.useFakeTimers().setSystemTime(new Date('2027-06-01T00:00:00Z'));
    const { isDuzzaFinalsWindow } = require('../src/app/lib/duzzaFinalsWindow');
    expect(isDuzzaFinalsWindow(new Date('2027-09-15T00:00:00Z'))).toBe(true);
    expect(isDuzzaFinalsWindow(new Date('2027-08-29T00:00:00Z'))).toBe(false); // main comp GF weekend
    expect(isDuzzaFinalsWindow(new Date('2027-10-02T06:00:00Z'))).toBe(true);  // AFL Grand Final day
    expect(isDuzzaFinalsWindow(new Date('2026-09-15T00:00:00Z'))).toBe(false); // last year's finals
  });

  test('date hints are per season and empty when unknown', () => {
    expect(s.duzzaFinalsWeekHints(2026)).toEqual({ 26: 'Sep 3–5', 29: 'Sep 26' });
    expect(s.duzzaFinalsWeekHints(2027)).toEqual({});
  });
});

describe('Opening Round', () => {
  const s = require('../src/app/lib/season');
  const { aflRoundOffset } = require('../src/app/lib/lockoutShared');

  test('is read off the fixtures', () => {
    expect(s.hasOpeningRound(require('../public/afl-2026.json'))).toBe(true);
    expect(s.hasOpeningRound(require('../public/afl-2027.json'))).toBe(false);
    expect(s.hasOpeningRound(undefined)).toBe(false);
  });

  test('a season with no Opening Round has NO round offset, whatever API round 0 says', () => {
    // 2027: neither our file nor the AFL API has a round 0. Treating the empty
    // API round 0 as "+1 offset" would read every round one week ahead.
    expect(aflRoundOffset({ localHasRoundZero: false, apiRoundZeroMatchCount: 0 })).toBe(0);
    expect(aflRoundOffset({ localHasRoundZero: false, apiRoundZeroMatchCount: 5 })).toBe(0);
  });

  test('with an Opening Round, the offset follows the API', () => {
    expect(aflRoundOffset({ localHasRoundZero: true, apiRoundZeroMatchCount: 5 })).toBe(0); // 2026
    expect(aflRoundOffset({ localHasRoundZero: true, apiRoundZeroMatchCount: 0 })).toBe(1);
  });
});

describe('static injury fallback', () => {
  test('is only served in the season it was written for', () => {
    jest.resetModules();
    jest.useFakeTimers().setSystemTime(new Date('2026-06-01T00:00:00Z'));
    const now = require('../src/app/lib/injuriesStatic');
    expect(now.STATIC_INJURIES_YEAR).toBe(2026);
    expect(Object.keys(now.INJURIES).length).toBeGreaterThan(50);

    jest.resetModules();
    jest.setSystemTime(new Date('2027-02-01T00:00:00Z'));
    const next = require('../src/app/lib/injuriesStatic');
    expect(next.INJURIES).toEqual({}); // nobody flagged from last year's list
    expect(next.INJURY_CONFIG.HEALTHY).toBeDefined();
  });

  test('scraped "Name (Team)" keys are reduced to bare names', () => {
    const { injuriesByPlayerName } = require('../src/app/lib/injuriesStatic');
    expect(injuriesByPlayerName({
      'Max Gawn (Melbourne)': { status: 'WEEKS', detail: 'Knee' },
      'Sam Darcy': { status: 'DOUBT', detail: 'Test' },
    })).toEqual({
      'Max Gawn': { status: 'WEEKS', detail: 'Knee' },
      'Sam Darcy': { status: 'DOUBT', detail: 'Test' },
    });
    expect(injuriesByPlayerName(undefined)).toEqual({});
  });
});

describe('isRealFixture', () => {
  const { isRealFixture } = require('../src/app/lib/lockoutShared');

  test('finals placeholders in the season file are not fixtures', () => {
    expect(isRealFixture({ HomeTeam: 'Sydney Swans', AwayTeam: 'GWS GIANTS' })).toBe(true);
    expect(isRealFixture({ HomeTeam: '1st', AwayTeam: '4th' })).toBe(false);
    expect(isRealFixture({ HomeTeam: 'Winner of QF1', AwayTeam: 'Winner of SF2' })).toBe(false);
    expect(isRealFixture({ HomeTeam: 'Carlton', AwayTeam: 'Lowest-ranked WF Winner' })).toBe(false);
  });

  test('every shipped season file seeds exactly its club-v-club games', () => {
    for (const year of [2025, 2026, 2027]) {
      const file = require(`../public/afl-${year}.json`);
      const real = file.filter(isRealFixture);
      expect(real.length).toBeGreaterThan(190);
      expect(real.every(f => f.RoundNumber <= 29)).toBe(true);
    }
    const next = require('../public/afl-2027.json').filter(isRealFixture);
    expect(Math.max(...next.map(f => f.RoundNumber))).toBe(24);
  });
});
