// Auth is imported explicitly: it is NOT in the API server bundle's auto-imports,
// so `Auth.user()` threw "Auth.user is not a function" at runtime in production
// while type-checking clean against the declarations. Everything else here is
// auto-imported as usual.
//
// Returns a single activity with its parsed GPS route (for the activity detail
// page / map). The ORM is snake_case; the response is mapped to camelCase.
import { Auth } from '@stacksjs/auth'
import { db } from '@stacksjs/orm'

import UserPrivacySetting from '../../Models/UserPrivacySetting'
import { toActivityPhotoPayload } from '../../Support/activityPhotoPayload'
import { avatarOf } from '../../Support/avatars'
import { ownIntegrity } from '../../Support/activityIntegrityCheck'
import { parseTrackSamples } from '../../../resources/functions/activity-integrity'
import { elevationProfile } from '../../../resources/functions/elevation-profile'
import { estimateCalories } from '../../../resources/functions/calories'
import Activity from '../../Models/Activity'
import User from '../../Models/User'
import { safeQuery } from '../../Support/safeQuery'

function parseSplits(raw: string | null): Array<{ mile: number, pace: string, elev: number }> {
  if (!raw)
    return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  }
  catch {
    return []
  }
}

export default new Action({
  name: 'Activity Show',
  description: 'Get a single activity, including its GPS route',
  method: 'GET',

  async handle(request) {
    const id = request.get<number>('id')
    if (!id)
      return response.json({ success: false, error: 'Activity ID is required' }, 400)

    try {
      const a = await Activity.find(id)
      if (!a)
        return response.json({ success: false, error: 'Activity not found' }, 404)

      // Visibility is derived exclusively from the authenticated session.
      const viewerId = (await Auth.user().catch(() => null))?.id ?? null
      const viewerFollowing = viewerId !== null
        ? new Set(((await Follow.where('follower_id', '=', viewerId).get()) ?? []).map((f: any) => f.following_id))
        : new Set<number>()
      const blockedIds = await blockedUserIdsFor(viewerId)
      if (!canViewActivity(a, viewerId, viewerFollowing, blockedIds))
        return response.json({ success: false, error: 'This activity is private' }, 403)
      const viewerKudosed = viewerId !== null && Boolean(await Kudos.where('giver_id', '=', viewerId).where('activity_id', '=', a.id).first())

      // gpx_data is a GeoJSON LineString / JSON coords string; parse to [{lat,lng}].
      const exactRoute = a.gpx_data ? parseGpsData(a.gpx_data) : []
      const privacy = viewerId !== a.user_id
        ? await safeQuery(() => UserPrivacySetting.where('user_id', '=', a.user_id).first(), null)
        : null
      const route = viewerId === a.user_id
        ? exactRoute
        : maskRouteEndpoints(exactRoute, privacy?.hide_start_end_meters ?? 400)

      /*
       * The drawn profile, built here rather than from the route above: the
       * route carries no altitude, and shipping the raw samples so the page
       * could derive one would mean 3.6MB of JSON for a ten-hour recording.
       *
       * Not masked the way the route is. Endpoint masking hides where somebody
       * lives; a line of altitude against distance says how high the ground
       * was, not where it is, so trimming it would cost the shape of the run
       * and protect nothing.
       */
      const profile = a.gpx_data ? elevationProfile(parseTrackSamples(a.gpx_data)) : null

      // Comments + their author names.
      const commentRows = await ActivityComment
        .where('activity_id', '=', id)
        .orderBy('created_at', 'asc')
        .get()
      // The athlete is loaded with the commenters, so the header has a name
      // and a face even when the activity is not in the browser's feed.
      const commenterIds = [...new Set([a.user_id, ...(commentRows ?? []).map((c: any) => c.user_id)].filter(Boolean))]
      const commenters = commenterIds.length ? await User.whereIn('id', commenterIds).get() : []
      const commenterName = new Map(commenters.map((u: any) => [u.id, u.name]))
      const commenterAvatar = new Map(commenters.map((u: any) => [u.id, avatarOf(u)]))
      const comments = (commentRows ?? []).map((c: any) => ({
        id: c.id,
        userId: c.user_id,
        userName: commenterName.get(c.user_id) ?? 'Unknown',
        userAvatar: commenterAvatar.get(c.user_id) ?? null,
        body: c.body,
        createdAt: c.created_at,
      }))

      // In upload order, which is the order the athlete put them in. Only
      // visible ones: a hidden photo is hidden from its own page too.
      const photoRows = await db.sql`
        SELECT uuid, activity_id, user_id, width, height, position, created_at
        FROM activity_photos
        WHERE activity_id = ${id} AND status = 'visible'
        ORDER BY position ASC, id ASC
      `.execute() as any[]
      const photos = (photoRows ?? []).map(row => toActivityPhotoPayload(row, viewerId === null ? null : Number(viewerId)))

      return response.json({
        success: true,
        activity: {
          id: a.id,
          userId: a.user_id,
          userName: commenterName.get(a.user_id) ?? null,
          userAvatar: commenterAvatar.get(a.user_id) ?? null,
          trailId: a.trail_id,
          activityType: a.activity_type,
          distance: a.distance,
          duration: a.duration,
          movingTime: a.moving_time ?? a.duration,
          pace: a.pace,
          elevation: a.elevation,
          heartRateAvg: a.heart_rate_avg ?? null,
          heartRateMax: a.heart_rate_max ?? null,
          splits: parseSplits(a.splits),
          // Computed here as well as in the index, from the same inputs, so the
          // detail page no longer renders whatever the feed happened to leave
          // in the store for this activity (#1011).
          calories: estimateCalories({
            activityType: a.activity_type,
            distanceMiles: a.distance,
            movingTime: a.moving_time ?? a.duration,
            elevationGainFeet: a.elevation,
          }),
          elevationProfile: profile,
          kudosCount: a.kudos_count ?? 0,
          viewerKudosed,
          notes: a.notes,
          hasGps: !!a.gpx_data,
          visibility: a.visibility ?? 'public',
          completedAt: a.completed_at,
          createdAt: a.created_at,
          ...ownIntegrity(a, viewerId),
          route,
          comments,
          photos,
        },
      })
    }
    catch (error) {
      console.error('[activities] show failed:', error)
      return response.json({ success: false, error: 'Failed to fetch activity' }, 500)
    }
  },
})
