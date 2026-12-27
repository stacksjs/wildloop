// Auth is imported explicitly: it is NOT in the API server bundle's auto-imports,
// so `Auth.user()` threw "Auth.user is not a function" at runtime in production
// while type-checking clean against the declarations. Everything else here is
// auto-imported as usual.
//
// The achievement unlock engine (#982). `evaluateAchievementsForUser` computes
// every metric from source-of-truth rows, upserts user_achievements progress,
// and notifies on fresh unlocks. It runs after the events that can move a
// metric (activity stored, territory claimed/conquered, kudos given) and is
// exposed as POST /api/achievements/evaluate for a manual refresh.
// Achievements never un-unlock: progress can fall (e.g. Empire Builder after
// losing land) but is_complete/completed_at are sticky once earned.

// eslint-disable-next-line pickier/no-unused-vars -- false positive: userId is used throughout the body
import { Auth } from '@stacksjs/auth'
import Activity from '../../Models/Activity'
import { cachedAchievements } from '../../Support/achievementCache'
import { safeQuery } from '../../Support/safeQuery'

export async function evaluateAchievementsForUser(userId: number): Promise<{
  evaluated: number
  unlocked: Array<{ id: number, name: string }>
}> {
  const definitions = await cachedAchievements()
  if (!definitions.length)
    return { evaluated: 0, unlocked: [] }

  // Narrow projections in parallel: skip multi-MB `gpx_data` and `notes` blobs on every activity!
  const [activities, kudosGiven, stats, existing] = await Promise.all([
    safeQuery(() => Activity.where('user_id', '=', userId)
      .select('distance', 'elevation', 'trail_id', 'completed_at', 'splits', 'integrity_status')
      .get(), []),
    safeQuery(() => Kudos.where('giver_id', '=', userId)
      .select('id')
      .get(), []),
    safeQuery(() => TerritoryStats.where('user_id', '=', userId)
      .select('territories_conquered', 'territories_defended', 'total_territories_owned')
      .first(), null),
    safeQuery(() => UserAchievement.where('user_id', '=', userId)
      .get(), []),
  ])

  // The fold itself lives in resources/functions/achievements.ts so the
  // database seeder computes a user's standing from exactly the same rules
  // this engine does, rather than a second copy of them.
  const metricValues = achievementMetricValues({ activities, kudosGiven, stats })

  const entries = computeAchievementProgress(definitions, metricValues)
  const existingByAchievement = new Map(existing.map((u: any) => [u.achievement_id, u]))
  const defById = new Map(definitions.map((d: any) => [d.id, d]))

  const unlocked: Array<{ id: number, name: string }> = []
  for (const entry of entries) {
    const row = existingByAchievement.get(entry.achievement_id)
    const wasComplete = !!row?.is_complete
    const isComplete = wasComplete || entry.is_complete // sticky once earned
    const freshUnlock = entry.is_complete && !wasComplete

    if (row) {
      if (row.progress !== entry.progress || !!row.is_complete !== isComplete) {
        await UserAchievement.forceUpdate(row.id, {
          progress: entry.progress,
          is_complete: isComplete,
          completed_at: row.completed_at ?? (freshUnlock ? new Date().toISOString() : null),
        })
      }
    }
    else {
      try {
        await UserAchievement.forceCreate({
          user_id: userId,
          achievement_id: entry.achievement_id,
          progress: entry.progress,
          is_complete: isComplete,
          completed_at: freshUnlock ? new Date().toISOString() : null,
        })
      }
      catch (err) {
        // Concurrent evaluations can race; the unique index (#972) keeps one row.
        if (!String(err).includes('UNIQUE constraint failed'))
          throw err
      }
    }

    if (freshUnlock) {
      const def = defById.get(entry.achievement_id)
      unlocked.push({ id: entry.achievement_id, name: def?.name ?? 'Achievement' })
      try {
        await UserNotification.forceCreate({
          recipient_id: userId,
          actor_id: userId,
          actor_name: 'Wildloop',
          type: 'achievement',
          body: `Achievement unlocked: ${def?.icon ?? '🏅'} ${def?.name ?? ''}`.trim(),
          link: '/profile',
          read: false,
        })
      }
      catch (err) {
        console.error('[achievements] unlock notification failed:', err)
      }
    }
  }

  return { evaluated: entries.length, unlocked }
}

export default new Action({
  name: 'Evaluate Achievements',
  description: 'Recompute the acting user\'s achievement progress and unlocks',
  method: 'POST',

  async handle(request) {
    const userId = (await Auth.user().catch(() => null))?.id
    if (!userId)
      return response.json({ success: false, error: 'Authentication required' }, 401)

    try {
      const result = await evaluateAchievementsForUser(userId)
      return response.json({ success: true, ...result })
    }
    catch (error) {
      console.error('Error evaluating achievements:', error)
      return response.json({ success: false, error: 'Failed to evaluate achievements' }, 500)
    }
  },
})
