import { CURRENT_YEAR } from '@/app/lib/constants';
import { getSessionUser } from '@/app/lib/auth';
import { createApiHandler, getCollectionForYear, parseYearParam, blockWritesForPastYear, withReadCache } from '../../lib/apiUtils';

// GET — Retrieve saved final standings for a year
export const GET = createApiHandler(async (request, db) => {
  const { searchParams } = new URL(request.url);
  const year = parseYearParam(searchParams);

  const collection = getCollectionForYear(db, 'final_standings', year);
  const doc = await collection.findOne({ year });

  if (doc) {
    return withReadCache(Response.json({
      year,
      standings: doc.standings,
      savedAt: doc.savedAt,
    }), 60);
  }

  return Response.json({
    year,
    standings: null,
    message: 'No final standings saved for this year',
  });
});

// POST — Save final standings for a year
export const POST = createApiHandler(async (request, db) => {
  // These standings set next season's draft order — signed-in players only.
  if (!getSessionUser(request)) {
    return Response.json({ error: 'Not authorised' }, { status: 403 });
  }

  const body = await request.json();
  const { standings, year: bodyYear } = body;

  const parsedYear = Number(bodyYear);
  const year = Number.isInteger(parsedYear) && parsedYear >= 2020 && parsedYear <= 2100 ? parsedYear : CURRENT_YEAR;

  // Final standings are the one thing that legitimately gets written AFTER a
  // season: they set next season's draft order, and that is often only saved in
  // the off-season — by which time the season is already "past". So last
  // season stays writable here; anything older is locked like everything else.
  if (year !== CURRENT_YEAR - 1) {
    const blocked = blockWritesForPastYear(year);
    if (blocked) return blocked;
  } else {
    // …but only until the draft they order has begun: changing the order under
    // a draft in progress would reassign whose pick is whose.
    const picks = await getCollectionForYear(db, 'draft_picks', CURRENT_YEAR).countDocuments({ Active: 1 });
    if (picks > 0) {
      return Response.json(
        { error: `The ${CURRENT_YEAR} draft has already started — its order can no longer be changed` },
        { status: 409 }
      );
    }
  }

  if (!standings || !Array.isArray(standings) || standings.length === 0) {
    return Response.json({ error: 'standings array is required' }, { status: 400 });
  }

  const collection = getCollectionForYear(db, 'final_standings', year);

  await collection.updateOne(
    { year },
    {
      $set: {
        year,
        standings,
        savedAt: new Date(),
      },
    },
    { upsert: true }
  );

  return Response.json({
    success: true,
    year,
    message: `Final standings saved for ${year}`,
  });
});
