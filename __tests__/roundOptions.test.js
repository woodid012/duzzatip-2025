import { firstRoundNumber, roundOptions } from '../src/app/lib/roundOptions';

const withOpening = [{ RoundNumber: 0 }, { RoundNumber: 1 }, { RoundNumber: 24 }];
const noOpening = [{ RoundNumber: 1 }, { RoundNumber: 2 }, { RoundNumber: 24 }, { RoundNumber: 25 }];
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe('firstRoundNumber', () => {
  test('is 0 while fixtures are not loaded', () => {
    expect(firstRoundNumber(undefined)).toBe(0);
    expect(firstRoundNumber(null)).toBe(0);
    expect(firstRoundNumber([])).toBe(0);
  });

  test('is 0 for a season with an Opening Round', () => {
    expect(firstRoundNumber(withOpening)).toBe(0);
  });

  test('is 1 for a season without an Opening Round', () => {
    expect(firstRoundNumber(noOpening)).toBe(1);
  });

  test('accepts string round numbers', () => {
    expect(firstRoundNumber([{ RoundNumber: '0' }, { RoundNumber: '1' }])).toBe(0);
    expect(firstRoundNumber([{ RoundNumber: '1' }])).toBe(1);
  });
});

describe('roundOptions', () => {
  test('keeps the historical 0-24 list while fixtures are not loaded', () => {
    expect(roundOptions(undefined)).toEqual(range(0, 24));
    expect(roundOptions([])).toEqual(range(0, 24));
  });

  test('lists 0-24 for a season with an Opening Round', () => {
    expect(roundOptions(withOpening)).toEqual(range(0, 24));
    expect(roundOptions(withOpening, { count: 25 })).toEqual(range(0, 24));
  });

  test('omits round 0 for a season without an Opening Round', () => {
    expect(roundOptions(noOpening)).toEqual(range(1, 24));
  });

  test('honours each picker\'s own count (upper bound unchanged)', () => {
    expect(roundOptions(withOpening, { count: 29 })).toEqual(range(0, 28));
    expect(roundOptions(noOpening, { count: 29 })).toEqual(range(1, 28));
  });

  test('the real 2027 fixture file has no Opening Round option; 2026 does', () => {
    const load = (y) => {
      try { return require(`../public/afl-${y}.json`); } catch { return null; }
    };
    const f2027 = load(2027);
    const f2026 = load(2026);
    if (f2027) expect(roundOptions(f2027)[0]).toBe(1);
    if (f2026) expect(roundOptions(f2026)[0]).toBe(0);
  });
});
