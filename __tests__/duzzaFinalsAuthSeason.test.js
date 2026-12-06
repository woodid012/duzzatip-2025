// A Duzza Finals session belongs to one season: entrant ids restart at 101 in
// every <year>_entrants collection, so last season's cookie must not log its
// holder in as whoever has that id this season.

function loadAt(isoNow) {
  jest.resetModules();
  jest.useFakeTimers().setSystemTime(new Date(isoNow));
  return require('../src/app/lib/duzzaFinalsAuth');
}
afterEach(() => jest.useRealTimers());

test('a session is valid in the season it was issued', () => {
  const auth = loadAt('2026-09-10T00:00:00Z');
  expect(auth.verifyFinalsSession(auth.signFinalsSession(101))).toEqual({ entrantId: 101 });
});

test('last season\'s session is rejected after the rollover, though unexpired', () => {
  const token = loadAt('2026-09-10T00:00:00Z').signFinalsSession(101);
  expect(loadAt('2027-03-01T00:00:00Z').verifyFinalsSession(token)).toBeNull();
});
