import type { TrailActivity } from './trailRanking'
import { db } from '@stacksjs/orm'
import { firstViewDay, RANKED_VIEW_DAYS } from './trailViews'

/**
 * What Wildloop's own athletes have done with each of a set of trails.
 *
 * This is the popularity signal a trail app is built on: who saved a trail,
 * who walked it, who photographed it. Today it is thin, and ranking leans on
 * what the catalog row gives away instead; as people use the app it takes
 * over by itself, with no change to the ranking.
 *
 * Distinct people, not rows: one athlete running the same loop every morning
 * is one person who likes it, not three hundred.
 *
 * And how often the trail page was looked at over the last 30 days, with the
 * number of those days anybody did (app/Support/trailViews.ts). Far weaker
 * than any of the above, and far more plentiful.
 *
 * Four grouped reads for a page's worth of candidates. Each is narrowed by
 * an index on `trail_id` (migrations 0000000182 and 0000000186), so the cost
 * follows the number of candidates rather than the size of the activity log.
 */
export async function trailEngagement(trailIds: number[]): Promise<Map<number, TrailActivity>> {
  const result = new Map<number, TrailActivity>()

  const ids = [...new Set(trailIds.map(Number).filter(id => Number.isInteger(id) && id > 0))]
  if (ids.length === 0)
    return result

  // Pass the id list as a single bound JSON array via `json_each` so SQLite
  // reuses 4 static prepared statements instead of compiling 4 huge unique
  // `IN (1,2,...,4000)` SQL strings on every near-me request.
  const idsJson = JSON.stringify(ids)

  const entry = (id: number): TrailActivity => {
    let value = result.get(id)
    if (!value) {
      value = { saves: 0, completions: 0, photos: 0, views: 0, viewDays: 0 }
      result.set(id, value)
    }
    return value
  }

  // A failed read costs that signal for one request and nothing else: the
  // list still ranks on everything else it knows.
  const since = firstViewDay(RANKED_VIEW_DAYS)

  const [saves, completions, photos, views] = await Promise.all([
    db.sql`
      SELECT trail_id, COUNT(DISTINCT user_id) AS n
      FROM saved_trails
      WHERE trail_id IN (SELECT value FROM json_each(${idsJson})) AND (is_saved = 1 OR has_visited = 1)
      GROUP BY trail_id
    `.execute().catch(() => []),
    db.sql`
      SELECT trail_id, COUNT(DISTINCT user_id) AS n
      FROM activities
      WHERE trail_id IN (SELECT value FROM json_each(${idsJson}))
      GROUP BY trail_id
    `.execute().catch(() => []),
    db.sql`
      SELECT trail_id, COUNT(DISTINCT user_id) AS n
      FROM trail_photos
      WHERE trail_id IN (SELECT value FROM json_each(${idsJson})) AND status = 'visible'
      GROUP BY trail_id
    `.execute().catch(() => []),
    db.sql`
      SELECT trail_id, SUM(views) AS n, COUNT(*) AS days
      FROM trail_view_days
      WHERE trail_id IN (SELECT value FROM json_each(${idsJson})) AND day >= ${since}
      GROUP BY trail_id
    `.execute().catch(() => []),
  ]) as Array<Array<{ trail_id: number, n: number, days?: number }>>

  for (const row of saves ?? [])
    entry(Number(row.trail_id)).saves = Number(row.n) || 0
  for (const row of completions ?? [])
    entry(Number(row.trail_id)).completions = Number(row.n) || 0
  for (const row of photos ?? [])
    entry(Number(row.trail_id)).photos = Number(row.n) || 0
  for (const row of views ?? []) {
    const value = entry(Number(row.trail_id))
    value.views = Number(row.n) || 0
    value.viewDays = Number(row.days) || 0
  }

  return result
}
