// Client-safe display constants for both finals UIs (the standalone /finals
// app and /pages/duzza-finals). Kept apart from the backend-owned
// src/app/lib/duzzaFinals.js, which pulls in server-only modules.
// The API's own per-week `label` is always preferred once it's loaded; these
// are just what renders before that first response lands.
import { CURRENT_YEAR, duzzaFinalsWeekHints } from '@/app/lib/season';

export const FINALS_ROUNDS = [26, 27, 28, 29];

export const FALLBACK_WEEK_LABELS = {
  26: 'Qualifying & Elimination Finals',
  27: 'Semi Finals',
  28: 'Preliminary Finals',
  29: 'Grand Final',
};

// Date hints shown before the AFL confirms fixtures. They change every year, so
// they live with the other per-season facts in lib/season.js
// (SEASONS[year].duzzaFinalsWeekHints); a week with no hint renders "TBC".
export const WEEK_DATE_HINTS = duzzaFinalsWeekHints(CURRENT_YEAR);

export const weekNumberForRound = (round) => round - 25;
