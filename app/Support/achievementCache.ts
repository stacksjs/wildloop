/**
 * In-process cache for static Achievement definitions.
 *
 * Achievement definitions change only on migration/seeding, yet every athlete
 * profile view and every post-activity achievement evaluation previously ran
 * `Achievement.all()`. Keeping them cached for 10 minutes removes a redundant
 * full-table read from hot social and activity write paths.
 */

const ACHIEVEMENT_CACHE_TTL_MS = 10 * 60 * 1000

let cached: { at: number, rows: any[] } | null = null

export async function cachedAchievements(now: number = Date.now()): Promise<any[]> {
  if (cached && now - cached.at < ACHIEVEMENT_CACHE_TTL_MS)
    return cached.rows
  const rows = (await Achievement.all()) ?? []
  // Only cache non-empty lists so a fresh/unseeded test DB does not pin [].
  if (rows.length > 0)
    cached = { at: now, rows }
  return rows
}

export function clearAchievementCache(): void {
  cached = null
}
