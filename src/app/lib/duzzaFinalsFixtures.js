// Ring-fenced finals-fixture sync for Duzza Finals.
//
// The season pipeline never INSERTS fixtures: `${year}_fixtures` is seeded
// once from public/afl-{year}.json (club-v-club rows only — the file's finals
// placeholders are skipped, so in effect it ends at round 24) and every refresh
// path only updates existing rows. Finals rounds (25-29: wildcard through the
// Grand Final) therefore have to be pulled in here — confirmed matchups are
// upserted as they firm up (wildcard winners resolve placeholder slots), and
// scores/dates are kept fresh on subsequent runs.
//
// Deliberately self-contained (own name normalisation) rather than reaching
// into fixtureCache's private helpers, per this comp's ring-fencing rule. The
// AFL token and matches URL come from the shared lockoutShared module.
import { DUZZA_FINALS_ABBREV_TO_FULL } from './duzzaFinals';
import { claimStamp } from './sharedCache';
import { getAFLToken, aflMatchesUrl } from './lockoutShared';
import { CURRENT_YEAR } from './season';

const SYNC_ROUNDS = [25, 26, 27, 28, 29]; // wildcard + the four finals weeks
const SYNC_INTERVAL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 4000;

let lastSyncAt = 0;
let syncInFlight = null;

// Normalised club name -> canonical full name as stored in ${year}_fixtures
// (the values of the abbrev map are the canonical spellings, e.g.
// "Gold Coast SUNS"). AFL API club names differ in casing/nicknames, so
// compare on lowercase alphanumerics only.
const norm = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const CANONICAL_BY_NORM = {};
for (const full of Object.values(DUZZA_FINALS_ABBREV_TO_FULL)) {
  CANONICAL_BY_NORM[norm(full)] = full;
}

function toCanonicalClub(apiName) {
  return CANONICAL_BY_NORM[norm(apiName)] || null;
}

// AFL "2026-09-03T10:10:00.000+0000" -> stored "2026-09-03 10:10:00Z",
// matching refresh-fixtures.js so nothing flip-flops formats.
function toFixtureDate(utcStartTime) {
  const iso = new Date(utcStartTime).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}Z`;
}

async function fetchRoundMatches(token, round) {
  const res = await fetch(
    aflMatchesUrl(round, 30),
    { headers: { 'x-media-mis-token': token }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }
  );
  if (!res.ok) throw new Error(`AFL matches HTTP ${res.status}`);
  const data = await res.json();
  return data.matches || [];
}

async function runSync(seasonDb, year) {
  const token = await getAFLToken(FETCH_TIMEOUT_MS);
  const collection = seasonDb.collection(`${year}_fixtures`);

  const settled = await Promise.allSettled(
    SYNC_ROUNDS.map(async (round) => ({ round, matches: await fetchRoundMatches(token, round) }))
  );

  for (const outcome of settled) {
    if (outcome.status === 'rejected') continue;
    const { round, matches } = outcome.value;

    // Read the round's rows once so newly-confirmed games (wildcard winners
    // slotting into placeholders) get the next stable MatchNumber in the
    // round's `${round}${nn}` range without renumbering earlier inserts, and
    // so the whole round goes to Mongo as one bulkWrite instead of a write
    // per match.
    const existingRows = await collection
      .find({ year, RoundNumber: round }, { projection: { HomeTeam: 1, AwayTeam: 1, _id: 0 } })
      .toArray();
    let existingInRound = existingRows.length;
    const known = new Set(existingRows.map((r) => `${r.HomeTeam}|${r.AwayTeam}`));
    const ops = [];

    for (const m of matches) {
      // Prefer club.name (stable English) over team.name, which the AFL
      // rotates through Indigenous-language variants during themed rounds.
      const home = toCanonicalClub(m.home?.team?.club?.name || m.home?.team?.name);
      const away = toCanonicalClub(m.away?.team?.club?.name || m.away?.team?.name);
      // Unresolved placeholder slots ("Winner of WF1") don't map to a club —
      // skip them; they upsert on a later run once the AFL confirms teams.
      if (!home || !away || !m.utcStartTime) continue;

      const homeScore = m.homeTeamScore?.matchScore?.totalScore ?? null;
      const awayScore = m.awayTeamScore?.matchScore?.totalScore ?? null;

      const key = `${home}|${away}`;
      const isNew = !known.has(key);
      if (isNew) {
        known.add(key);
        existingInRound += 1;
      }

      // A score is only ever written when the feed actually carries one. The
      // AFL API omits the score field on LIVE matches and on degraded
      // responses, and this sync re-pulls every finals round on every pass —
      // so writing `?? null` blanked decided games' scores until a later good
      // pass put them back, and every dead cert on those games came and went
      // with it. A stored score is never overwritten with nothing; a new row
      // just starts without one.
      const hasScore = homeScore !== null && awayScore !== null;
      if (!hasScore && m.status === 'CONCLUDED') {
        console.warn(`Duzza Finals sync: ${home} v ${away} (round ${round}) is CONCLUDED but carries no score — leaving the stored one`);
      }

      ops.push({
        updateOne: {
          filter: { year, RoundNumber: round, HomeTeam: home, AwayTeam: away },
          update: {
            $set: {
              DateUtc: toFixtureDate(m.utcStartTime),
              ...(hasScore ? { HomeTeamScore: homeScore, AwayTeamScore: awayScore } : {}),
            },
            $setOnInsert: {
              year,
              RoundNumber: round,
              HomeTeam: home,
              AwayTeam: away,
              // e.g. 2601, 2602 — disjoint from the season file's 1..N numbering
              // and stable for the life of the row (tips key on MatchNumber).
              MatchNumber: round * 100 + existingInRound,
              // Mongo won't take a field in both $set and $setOnInsert.
              ...(hasScore ? {} : { HomeTeamScore: null, AwayTeamScore: null }),
            },
          },
          upsert: true,
        },
      });
    }

    if (ops.length > 0) await collection.bulkWrite(ops, { ordered: true });

    // Once the AFL has confirmed a matchup for the round, any placeholder row
    // still stored for it ("1st" v "4th", "Winner of QF1" — seeded from an old
    // season file) is dead weight that would stop the round ever reading as
    // fully scored. Clear them; never touches a row between two real clubs.
    if (ops.length > 0) {
      const placeholders = existingRows.filter(
        (r) => !toCanonicalClub(r.HomeTeam) || !toCanonicalClub(r.AwayTeam)
      );
      for (const r of placeholders) {
        await collection.deleteMany?.({ year, RoundNumber: round, HomeTeam: r.HomeTeam, AwayTeam: r.AwayTeam });
      }
    }
  }
}

// Throttled, never-throwing entry point — call from any duzza-finals API
// route. Shares one in-flight promise so concurrent requests don't stack
// sync passes.
// How long one instance's sync stands in for everyone else's. Deliberately
// far shorter than the per-instance interval: the stamp is claimed before the
// AFL pull, so a claimant whose pull fails would otherwise block every
// instance for the whole interval — and this is the path a finals score lands
// by, which the week's dead certs and the next week's matchup wait on.
const SYNC_CLAIM_MS = 90 * 1000;

export async function syncFinalsFixtures(seasonDb, year) {
  // The AFL feed this pulls is always the CURRENT season's. Asked about a past
  // season (the Past Seasons browser), it would write this year's finals into
  // that year's fixtures — so past seasons are simply left as they finished.
  if (Number(year) !== CURRENT_YEAR) return;
  if (Date.now() - lastSyncAt < SYNC_INTERVAL_MS) return;
  if (syncInFlight) {
    await syncInFlight.catch(() => {});
    return;
  }
  // The throttle above is per instance; the stamp makes it hold across
  // instances, so a fleet of cold lambdas doesn't each pull the AFL feed.
  // Losing the claim doesn't spend this instance's interval — it gets another
  // go once the claim lapses, in case the claimant's pull failed.
  if (!(await claimStamp(`finals-fixture-sync:${year}`, SYNC_CLAIM_MS))) return;
  lastSyncAt = Date.now();
  syncInFlight = runSync(seasonDb, year)
    .catch((err) => {
      // A failed pull earns a retry on the next request, not in ten minutes.
      lastSyncAt = 0;
      console.warn(`Duzza Finals fixture sync failed: ${err.message}`);
    })
    .finally(() => {
      syncInFlight = null;
    });
  await syncInFlight;
}
