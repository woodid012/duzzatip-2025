# New-season rollover

How DuzzaTip moves from one season to the next. Almost all of it is automatic;
the few human steps are listed in order below. Run this at any point to see
exactly where things stand:

```bash
npm run season:check                  # the live season
npm run season:check -- --year=2027   # rehearse next season before New Year
```

It is read-only and prints, for every item, whether it is ready and the command
or click that fixes it if not.

## How the season is decided

`src/app/lib/season.js` is the only place that knows the year. Everything —
pages, API routes, CLI scripts, GitHub workflows — reads it from there.

- **The season is the calendar year in Melbourne.** At midnight on 1 January
  (Melbourne time) the whole app switches to the new season at once, on the
  server and in every browser.
- Every MongoDB collection is named `<year>_…` (`2027_squads`, `2027_tips`, …),
  so a new year simply starts on empty collections. Nothing is migrated and
  nothing from last season is touched.
- Last season becomes read-only and appears under **Past Seasons** by itself.
- **Redeploy once on 1 January** (any push, or "Redeploy" in Vercel). Dynamic
  pages and every API route switch by themselves, but the few statically
  prerendered bits (page titles, the app manifest) keep the year they were
  built with until the next deploy.
- A `--year` that can't be used (`--year 2027` with a space, `--year=2024`)
  stops the script with an error rather than quietly running on this season.

### Overriding the year

| Where | How |
|-------|-----|
| Any root CLI script | `node lockout-notify.js --dry-run --year=2027` |
| Through npm | `npm run draft -- --year=2027` (note the `--`) |
| CI / shell | `SEASON_YEAR=2027` |
| The deployed app | Vercel env var `NEXT_PUBLIC_SEASON_YEAR=2027`, then redeploy |

Use `NEXT_PUBLIC_SEASON_YEAR` (not `SEASON_YEAR`) on Vercel so the browser and
the server agree. Two uses: set it to **last** year to keep the app showing the
finished season through January until you're ready, or to **next** year to
preview early. Remove it afterwards — while it is set the app will not roll
over by itself.

## The checklist

### 1. Close out the old season — save the draft order

App → **Season Ladder** → select Round 24 → **Save Draft Order**.

This writes `<old year>_final_standings`, which is where the new season's draft
order comes from. It can still be done after New Year (Past Seasons → old year →
Season Ladder); last season's standings stay writable for exactly this reason.
If it is skipped, the draft falls back to a stale hardcoded order — `season:check`
flags this as blocking.

### 2. Fixtures — nothing to do

`public/afl-<year>.json` is downloaded and kept correct by the **Update AFL
Fixtures** workflow, which follows the season automatically — and from October
it also fetches **next** season's file, so it is already deployed when the app
rolls over. The app seeds `<year>_fixtures` in MongoDB from that file on first
load and then self-heals kickoff times from the AFL API.

The file also lists the AFL finals as placeholders ("1st v 4th", "Winner of
QF1"). Those are never seeded: the Duzza Finals sync inserts the real matchups
from the AFL API in September (and clears any placeholder row it finds).

To fetch a season's file by hand (e.g. before New Year):

```bash
npm run season:fixtures -- --year=2027    # download + correct kickoff times, then commit
```

or run the workflow from the Actions tab with the `year` input.
`public/afl-2027.json` is already committed.

### 3. Players

```bash
npm run season:players:dry    # preview the diff
npm run season:players        # AFL API -> <year>_players, sync <year>_squads
```

(Before New Year add `-- --year=2027`. The admin page `/pages/update-players`
does the same thing from the deployed app.) Re-run after the AFL's pre-season
list changes and again after the mid-season draft.

### 4. Draft

Run the draft from the app's **Draft** page. The order is read from last
season's saved standings (step 1).

`npm run draft` (add `-- --mock` to rehearse) is the terminal assistant. It needs
no yearly editing: it ranks on the last two seasons' `<year>_game_results`,
takes the player pool from `<year>_players`, works out bye rounds from the
fixture file, and reads the draft order and injury list from MongoDB.

### 5. During the season — nothing new

The lockout notifier, stats refresh, injuries scrape and fixture refresh all
follow the season. Early-season lineups blend in last season's numbers until a
player has 10 games.

### 6. Before finals (late August)

`npm run season:check` compares the Duzza Finals landing-page window against the
real finals dates and warns if they don't line up. If it does, set
`duzzaFinalsWindow` for the year in `SEASONS` (`src/app/lib/season.js`).
Optionally add `duzzaFinalsWeekHints` there — the dates shown on the `/finals`
rules page before fixtures are confirmed.

## Per-season facts (`SEASONS` in `season.js`)

None are required. A year with no entry still works.

| Key | What | If missing |
|-----|------|-----------|
| `aflCompSeasonId` | AFL API id of the year's premiership | Looked up from the AFL API at runtime |
| `duzzaFinalsWindow` | Dates the landing page becomes Duzza Finals | Default 25 Aug – 7 Oct |
| `duzzaFinalsWeekHints` | Cosmetic dates on the `/finals` rules page | Shows "TBC" |

2027 is filled in: comp season id `102`, finals window 31 Aug – 6 Oct (an
estimate from the placeholder finals dates — re-check per step 6).

## What 2027 changes

- **No Opening Round.** The season starts at Round 1 (17 March). The AFL-API
  round mapping, bye rounds and round detection all read this off the fixture
  file. The round pickers still list "Opening Round" as an (empty) option.
- **A week later.** Home-and-away ends 29 August, AFL Grand Final expected
  Saturday 2 October.
- Round numbering is otherwise unchanged: home-and-away 1–24 (main-comp finals
  in 22–24), AFL finals 25–29, Duzza Finals 26–29.

## Things that would need code

`season:check` notices all of these.

- **The AFL changes the season length.** `MAIN_SEASON_FINAL_ROUND`
  (`constants.js`), the main-comp finals rounds 22–24 (`finals_utils.js`) and
  `FINALS_ROUNDS` (`finals/lib/constants.js`, `duzzaFinals.js`) assume the shape
  above.
- **A new club** (Tasmania is due in 2028): add it to `TEAM_ALIASES`,
  `SQUIGGLE_TEAMS` and `SPORTSBET_ALIASES` in `lockoutShared.js` and the
  abbreviation maps in `update-player-list.js` / `api/update-players`.
- **Team renames in the league**: `USER_NAMES` / `TEAM_LOGOS` in `constants.js`.

## Pre-draft analysis (optional)

Two offline companions to `npm run draft`. Both follow the season, read only
MongoDB (no CSV/XLSX downloads), and write `public/draft-guide-<year>.xlsx` —
created if missing; each script replaces only its own sheets, so they can be
run in either order and re-run.

| Command | What it writes |
|---|---|
| `npm run draft:guide` | Draft board, a top-100 sheet per position, dual-position value and strategy sheets, scored game-by-game on `<year-1>_game_results` for players in `<year>_players`. |
| `npm run draft:simulate` | Simulates the full snake draft on the blended `<year-1>` / `<year-2>` stats and writes the hidden "DT-My Draft Plan" sheet. Needs the draft order from step 1 — it warns loudly and uses a stale fallback order without it. |

Add `-- --year=2027` to run them before New Year. The workbook holds your own
draft plan and sits under `public/`: don't commit it unless you want the league
to be able to download it.
