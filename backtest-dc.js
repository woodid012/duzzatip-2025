// Backtest dead-cert thresholds against the two seasons before the current one
// (or any seasons: node backtest-dc.js --years=2025,2026).
// Uses Squiggle aggregate confidence (the script's primary source, mirrors lockout-notify.js).
require("dotenv").config({ path: ".env.local" });
const { MongoClient } = require("mongodb");
const axios = require("axios");

const { CURRENT_YEAR } = require("./src/app/lib/season");
const yearsArg = process.argv.find(a => a.startsWith("--years="));
const YEARS = yearsArg
  ? yearsArg.split("=")[1].split(",").map(Number).filter(Number.isInteger)
  : [CURRENT_YEAR - 2, CURRENT_YEAR - 1];
const WIN_PTS = 6, LOSS_PTS = -12;

// Squiggle's 18 team names → our fixture-file team names. See route.js for the
// full explanation; we match by translating Squiggle's name to the fixture's.
const SQUIGGLE_TEAMS = {
  "Adelaide":                "Adelaide Crows",
  "Brisbane Lions":          "Brisbane Lions",
  "Carlton":                 "Carlton",
  "Collingwood":             "Collingwood",
  "Essendon":                "Essendon",
  "Fremantle":               "Fremantle",
  "Geelong":                 "Geelong Cats",
  "Gold Coast":              "Gold Coast SUNS",
  "Greater Western Sydney":  "GWS GIANTS",
  "Hawthorn":                "Hawthorn",
  "Melbourne":               "Melbourne",
  "North Melbourne":         "North Melbourne",
  "Port Adelaide":           "Port Adelaide",
  "Richmond":                "Richmond",
  "St Kilda":                "St Kilda",
  "Sydney":                  "Sydney Swans",
  "West Coast":              "West Coast Eagles",
  "Western Bulldogs":        "Western Bulldogs",
};

function aggHomePct(squiggleTips, homeTeam, awayTeam) {
  // Case-insensitive on the fixture side because 2024 used "GWS Giants" /
  // "Gold Coast Suns" while 2025+ uses "GWS GIANTS" / "Gold Coast SUNS".
  const h = homeTeam.toLowerCase(), a = awayTeam.toLowerCase();
  const cands = squiggleTips.filter(t =>
    SQUIGGLE_TEAMS[t.hteam]?.toLowerCase() === h &&
    SQUIGGLE_TEAMS[t.ateam]?.toLowerCase() === a
  );
  if (!cands.length) return null;
  const sum = cands.reduce((a, t) => {
    const h = parseFloat(t.hconfidence);
    if (!Number.isNaN(h)) return a + h;
    const c = parseFloat(t.confidence);
    if (Number.isNaN(c)) return a + 50;
    // Compare t.tip to t.hteam (Squiggle's own naming) — comparing to homeTeam
    // (fixture naming) flips orientation for teams whose Squiggle short name
    // differs from the fixture name (e.g. "Sydney" vs "Sydney Swans").
    return a + (t.tip === t.hteam ? c : 100 - c);
  }, 0);
  return sum / cands.length;
}

(async () => {
  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  const db = client.db("afl_database");

  // Build dataset: { year, round, home, away, homePct, confidence, tippedHome, winner }
  const dataset = [];

  for (const year of YEARS) {
    const fixtures = await db.collection(`${year}_fixtures`).find({
      HomeTeamScore: { $ne: null },
      AwayTeamScore: { $ne: null },
    }).toArray();

    const rounds = [...new Set(fixtures.map(f => f.RoundNumber))].sort((a, b) => a - b);
    process.stdout.write(`${year}: fetching ${rounds.length} rounds`);

    for (const round of rounds) {
      let squig = [];
      try {
        const res = await axios.get(
          `https://api.squiggle.com.au/?q=tips;year=${year};round=${round}`,
          { headers: { "User-Agent": "duzzatip-backtest" }, timeout: 15000 }
        );
        squig = res.data?.tips || [];
      } catch (e) {
        process.stdout.write(`!`);
        continue;
      }
      process.stdout.write(".");

      for (const f of fixtures.filter(x => x.RoundNumber === round)) {
        const hScore = f.HomeTeamScore, aScore = f.AwayTeamScore;
        if (hScore === aScore) continue; // skip draws — push under most rules
        const winner = hScore > aScore ? f.HomeTeam : f.AwayTeam;
        const hp = aggHomePct(squig, f.HomeTeam, f.AwayTeam);
        if (hp === null) continue;
        const tipHome = hp >= 50;
        const tippedTeam = tipHome ? f.HomeTeam : f.AwayTeam;
        const conf = Math.max(hp, 100 - hp);
        dataset.push({
          year, round,
          home: f.HomeTeam, away: f.AwayTeam,
          confidence: conf,
          tippedTeam,
          winner,
          correct: tippedTeam === winner,
        });
      }
      // Be polite to Squiggle
      await new Promise(r => setTimeout(r, 350));
    }
    process.stdout.write("\n");
  }

  console.log(`\nTotal matches with confidence + result: ${dataset.length}`);

  // Threshold sweep
  const thresholds = [];
  for (let t = 50; t <= 95; t += 1) thresholds.push(t);

  console.log("\nThreshold | Picks | Wins | Losses | Win% | Net pts | Pts/pick");
  console.log("----------|-------|------|--------|------|---------|---------");
  for (const th of thresholds) {
    const picks = dataset.filter(d => d.confidence >= th);
    const wins = picks.filter(d => d.correct).length;
    const losses = picks.length - wins;
    const net = wins * WIN_PTS + losses * LOSS_PTS;
    const winPct = picks.length ? (wins / picks.length * 100).toFixed(1) : "—";
    const ppp = picks.length ? (net / picks.length).toFixed(2) : "—";
    if (th % 5 === 0 || th === 67) {
      console.log(
        `   ${String(th).padStart(2)}%    | ${String(picks.length).padStart(5)} | ${String(wins).padStart(4)} | ${String(losses).padStart(6)} | ${winPct.padStart(4)} | ${String(net).padStart(7)} | ${ppp.padStart(7)}`
      );
    }
  }

  // Optimal threshold
  let best = { th: null, net: -Infinity };
  for (const th of thresholds) {
    const picks = dataset.filter(d => d.confidence >= th);
    const wins = picks.filter(d => d.correct).length;
    const net = wins * WIN_PTS + (picks.length - wins) * LOSS_PTS;
    if (net > best.net) best = { th, net, picks: picks.length, wins };
  }
  console.log(`\nOptimal: ≥${best.th}% → ${best.picks} picks, ${best.wins} wins, NET ${best.net} pts`);

  // Bin-by-bin observed accuracy
  console.log("\nObserved accuracy by confidence bin:");
  console.log("Bin       | N   | Wins | Win% | EV/pick");
  console.log("----------|-----|------|------|--------");
  const bins = [[50,60],[60,67],[67,70],[70,75],[75,80],[80,85],[85,90],[90,101]];
  for (const [lo, hi] of bins) {
    const picks = dataset.filter(d => d.confidence >= lo && d.confidence < hi);
    const wins = picks.filter(d => d.correct).length;
    const winPct = picks.length ? (wins / picks.length * 100).toFixed(1) : "—";
    const ev = picks.length ? ((wins * WIN_PTS + (picks.length - wins) * LOSS_PTS) / picks.length).toFixed(2) : "—";
    console.log(`${String(lo).padStart(3)}-${String(hi - 1).padStart(3)}%  | ${String(picks.length).padStart(3)} | ${String(wins).padStart(4)} | ${winPct.padStart(4)} | ${ev.padStart(6)}`);
  }

  await client.close();
})().catch(e => { console.error(e); process.exit(1); });
