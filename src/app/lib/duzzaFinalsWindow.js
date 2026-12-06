// Client-safe (no DB imports) window check for the Duzza Finals period —
// while it's on, the app's default landing page becomes the finals interface.
// Deliberately date-based rather than fixture-based so it works before the
// finals rounds land in the fixtures collection.
//
// The dates are per season and live in season.js (SEASONS[year].duzzaFinalsWindow);
// a season with none configured gets a generous 25 Aug – 7 Oct default.
import { CURRENT_YEAR, duzzaFinalsWindow } from './season';

const { start, end } = duzzaFinalsWindow(CURRENT_YEAR);
export const DUZZA_FINALS_HOME_START = start;
export const DUZZA_FINALS_HOME_END = end;

export function isDuzzaFinalsWindow(date = new Date()) {
  const t = date.getTime();
  return t >= DUZZA_FINALS_HOME_START && t <= DUZZA_FINALS_HOME_END;
}
