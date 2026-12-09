import { safeQuery } from '../../Support/safeQuery'

// No imports needed - everything is auto-imported!
//
// POST /api/territories/recompute-ranks (auth) - recomputes weekly + all-time
// leaderboard ranks and persists them to territory_stats (#944). The ranking
// math lives in resources/functions/ranks.ts; ClaimTerritoryAction and
// ProcessActivityConquestAction call `recomputeTerritoryRanks` after every
// holding change so persisted ranks never go stale between requests, and
// `buddy territory:ranks` covers cron/CLI.

export async function recomputeTerritoryRanks(): Promise<{ updated: number, total: number }> {
  // Only the trailing 7-day window feeds weekly_rank; filter in SQL with an
  // 8-day floor to tolerate both `YYYY-MM-DD HH:MM:SS` and ISO `T` timestamps.
  const since = new Date(Date.now() - 8 * 86_400_000).toISOString().slice(0, 10)
  const [stats, gainEvents] = await Promise.all([
    safeQuery(() => TerritoryStats.query()
      .select('id', 'user_id', 'total_area_owned', 'total_territories_owned', 'weekly_rank', 'all_time_rank')
      .get(), []),
    safeQuery(() => TerritoryHistory.whereIn('event_type', ['claimed', 'conquered'])
      .select('user_id', 'event_type', 'area_at_event', 'created_at')
      .where('created_at', '>=', since)
      .get(), []),
  ])
  if (!stats.length)
    return { updated: 0, total: 0 }

  const assignments = computeTerritoryRankAssignments(stats, gainEvents)
  const statsById = new Map(stats.map((s: any) => [s.id, s]))

  let updated = 0
  for (const a of assignments) {
    const current = statsById.get(a.id)
    if (current && current.weekly_rank === a.weekly_rank && current.all_time_rank === a.all_time_rank)
      continue
    await TerritoryStats.forceUpdate(a.id, {
      weekly_rank: a.weekly_rank,
      all_time_rank: a.all_time_rank,
    })
    updated++
  }
  return { updated, total: assignments.length }
}

export default new Action({
  name: 'Compute Territory Ranks',
  description: 'Recompute and persist weekly + all-time territory leaderboard ranks',
  method: 'POST',

  async handle() {
    try {
      const { updated, total } = await recomputeTerritoryRanks()

      const stats = (await TerritoryStats.all()) ?? []
      const ranks = stats
        .map((s: any) => ({
          userId: s.user_id,
          weeklyRank: s.weekly_rank,
          allTimeRank: s.all_time_rank,
          totalAreaOwned: s.total_area_owned || 0,
        }))
        .sort((a: any, b: any) => a.allTimeRank - b.allTimeRank)

      return response.json({ success: true, updated, total, ranks })
    }
    catch (error) {
      console.error('Error computing territory ranks:', error)
      return response.json({ success: false, error: 'Failed to compute ranks' }, 500)
    }
  },
})
