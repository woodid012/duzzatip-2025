// scripts/download-fixtures.js
//
// Downloads the season's fixture list from fixturedownload.com into
// public/afl-<year>.json. Run by .github/workflows/update-fixtures.yml (which
// then corrects the kickoff times from the AFL API via refresh-fixtures.js).
//
// <year> is the current season from src/app/lib/season.js. To fetch another
// one — e.g. next season's file once the AFL has released the fixture:
//   node src/app/scripts/download-fixtures.js --year=2027
//
// --refresh  also correct the kickoff times from the AFL API straight after
//            (what `npm run season:fixtures` does; JSON file only, no MongoDB).
const fs = require('fs').promises;
const path = require('path');
const axios = require('axios');
const { CURRENT_YEAR } = require('../lib/season');

async function downloadFixtures(year = CURRENT_YEAR) {
  console.log(`Fetching AFL fixtures for ${year}...`);

  // Navigate up two directories from the scripts folder to reach the project root
  // From: /src/app/scripts/ to: / (project root)
  const projectRoot = path.resolve(__dirname, '..', '..', '..');
  const publicDir = path.join(projectRoot, 'public');
  await fs.mkdir(publicDir, { recursive: true });

  const response = await axios.get(`https://fixturedownload.com/feed/json/afl-${year}`);
  if (response.status !== 200) {
    throw new Error(`Failed to fetch fixtures: ${response.status} ${response.statusText}`);
  }

  // Never replace a good file with junk: before the AFL releases a season's
  // fixture the feed answers with an empty list (or an error page), and every
  // lockout in the app is computed from this file.
  const fixtures = response.data;
  const looksValid = Array.isArray(fixtures) && fixtures.length > 0 &&
    fixtures.every(f => Number.isInteger(f.RoundNumber) && f.HomeTeam && f.AwayTeam && f.DateUtc);
  if (!looksValid) {
    throw new Error(`fixturedownload.com has no usable ${year} fixture yet — existing file left untouched`);
  }

  const fixturesPath = path.join(publicDir, `afl-${year}.json`);
  await fs.writeFile(fixturesPath, JSON.stringify(fixtures, null, 2) + '\n');

  console.log(`Saved ${fixtures.length} fixtures to ${fixturesPath}`);
  return fixtures;
}

if (require.main === module) {
  (async () => {
    await downloadFixtures();
    if (process.argv.includes('--refresh')) {
      const { refreshFixtures } = require('../../../refresh-fixtures');
      const r = await refreshFixtures({ updateMongo: false });
      if (r.ok && r.changes.length === 0) console.log('✓ Kickoff times already match the AFL API.');
    }
  })().catch(err => {
    console.error('Failed to download fixtures:', err.message);
    process.exit(1);
  });
}

module.exports = { downloadFixtures };
