// Auth is imported explicitly: it is NOT in the API server bundle's auto-imports,
// so `Auth.user()` threw "Auth.user is not a function" at runtime in production
// while type-checking clean against the declarations. Everything else here is
// auto-imported as usual.
//
// GET /api/users/{id} - public athlete profile: identity, aggregated stats
// (from real activities + territory_stats), social counts, and recent activities.

import { Auth } from '@stacksjs/auth'
import { db } from '@stacksjs/orm'
import { activityRoutePreview, hiddenEndMetres } from '../../Support/activityRoutePreview'
import { profileFields } from '../../Support/avatars'
import User from '../../Models/User'
import { safeQuery } from '../../Support/safeQuery'

export default new Action({
  name: 'Athlete Show',
  description: 'Public athlete profile with aggregated stats',
  method: 'GET',

  async handle(request) {
    const userId = Number(request.get<number>('id'))
    if (!Number.isSafeInteger(userId) || userId <= 0)
      return response.json({ success: false, error: 'User ID is required' }, 400)

    try {
      const [user, viewer] = await Promise.all([
        User.find(userId),
        Auth.user().catch(() => null),
      ])
      if (!user)
        return response.json({ success: false, error: 'User not found' }, 404)

      // Visibility (#957): everything derived from this athlete's activities -
      // the recent list AND the aggregate totals - must only reflect what the
      // VIEWER is allowed to see, so private mileage never leaks into a public
      // profile. Viewer identity comes only from the authenticated session.
      const viewerId = viewer?.id ?? null
      const [blockedIds, viewerFollowsAthlete, tStats, followerCount, followingCount, hideMetres] = await Promise.all([
        blockedUserIdsFor(viewerId),
        viewerId !== null && viewerId !== userId
          ? safeQuery(() => Follow.where('follower_id', '=', viewerId).where('following_id', '=', userId).first(), null).then(Boolean)
          : Promise.resolve(false),
        safeQuery(() => TerritoryStats.where('user_id', '=', userId).first(), null),
        safeQuery(() => Follow.where('following_id', '=', userId).count(), 0),
        safeQuery(() => Follow.where('follower_id', '=', userId).count(), 0),
        hiddenEndMetres([userId]),
      ])
      if (blockedIds.has(userId))
        return response.json({ success: false, error: 'User not found' }, 404)

      // Match `canViewActivity` in SQL so we never load multi-MB `gpx_data`
      // blobs for historical activities beyond the 8 shown on the profile.
      const visibilityClause = viewerId === userId
        ? '1 = 1'
        : viewerFollowsAthlete
          ? `(COALESCE(visibility, 'public') = 'public' OR visibility = 'followers')`
          : `COALESCE(visibility, 'public') = 'public'`
      const visibilitySql = db.unsafe(visibilityClause)

      const [aggRows, recentRows] = await Promise.all([
        safeQuery(() => db.sql`
          SELECT COUNT(*) AS count,
            COALESCE(SUM(distance), 0) AS total_distance,
            COALESCE(SUM(elevation), 0) AS total_elevation
          FROM activities
          WHERE user_id = ${userId} AND ${visibilitySql}
        `.execute(), []) as Promise<Array<{ count: number, total_distance: number, total_elevation: number }>>,
        safeQuery(() => db.sql`
          SELECT id, user_id, trail_id, activity_type, distance, duration, elevation, gpx_data, visibility, completed_at
          FROM activities
          WHERE user_id = ${userId} AND ${visibilitySql}
          ORDER BY completed_at DESC
          LIMIT 8
        `.execute(), []) as Promise<any[]>,
      ])

      const trailIds = [...new Set((recentRows ?? []).map((a: any) => Number(a.trail_id)).filter(id => Number.isSafeInteger(id) && id > 0))]
      const trails = trailIds.length
        ? await safeQuery(() => Trail.whereIn('id', trailIds).select('id', 'name', 'geometry').get(), [])
        : []
      const trailName = new Map((trails ?? []).map((t: any) => [t.id, t.name]))
      const trailGeometry = new Map((trails ?? []).map((t: any) => [t.id, t.geometry]))

      const agg = aggRows?.[0]
      const activityCount = Number(agg?.count ?? 0) || 0
      const totalDistance = Number(agg?.total_distance ?? 0) || 0
      const totalElevation = Number(agg?.total_elevation ?? 0) || 0

      // The same masked shape the feed draws: a visitor sees where somebody
      // ran without seeing where they start and finish.
      const previewContext = { viewerId, trailGeometry, hideMetres }

      const recentActivities = (recentRows ?? []).map((a: any) => ({
        id: a.id,
        activityType: a.activity_type,
        trailName: a.trail_id ? (trailName.get(a.trail_id) ?? null) : null,
        distance: a.distance,
        duration: a.duration,
        elevationGain: a.elevation ?? 0,
        completedAt: a.completed_at,
        route: activityRoutePreview(a, previewContext),
      }))

      return response.json({
        success: true,
        // avatar, bio, location and joinedAt: the public half of a profile.
        user: { id: user.id, name: user.name, ...profileFields(user) },
        stats: {
          activityCount,
          totalDistance: Number(totalDistance.toFixed(1)),
          totalElevation,
          territoriesOwned: tStats?.total_territories_owned ?? 0,
          totalArea: tStats?.total_area_owned ?? 0,
          territoriesConquered: tStats?.territories_conquered ?? 0,
          xp: tStats?.xp ?? 0,
        },
        followerCount: Number(followerCount) || 0,
        followingCount: Number(followingCount) || 0,
        recentActivities,
      })
    }
    catch (error) {
      console.error('Error fetching athlete profile:', error)
      return response.json({ success: false, error: 'Failed to fetch profile' }, 500)
    }
  },
})
