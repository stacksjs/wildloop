// Auth is imported explicitly: it is NOT in the API server bundle's auto-imports,
// so `Auth.user()` threw "Auth.user is not a function" at runtime in production
// while type-checking clean against the declarations. Everything else here is
// auto-imported as usual.
//
// Lists activities for the feed / profile. Optional ?user_id filter. Joins the
// owner's name and the trail name so the feed can render without extra lookups.
// The ORM is snake_case; the response is camelCase for the frontend.

import { Auth } from '@stacksjs/auth'
import { db } from '@stacksjs/orm'

import { trailGradeFields } from '../../Support/trailGrade'
import { toActivityPhotoPayload } from '../../Support/activityPhotoPayload'
import { activityRoutePreview, hiddenEndMetres } from '../../Support/activityRoutePreview'
import { withBestTrailCovers } from '../../Support/trailCovers'
import { avatarOf } from '../../Support/avatars'
import { ownIntegrity } from '../../Support/activityIntegrityCheck'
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

/** Longest title the feed lays out on one line before it has to clamp. */
const MAX_TITLE_LENGTH = 80

/**
 * The part of the day a run happened in, from its local hour.
 *
 * A feed is read in reverse-chronological order, so the date is already
 * established by position and by the "3h ago" under the name. What is missing
 * is the character of the run, and "Evening" carries more of that than
 * "9/9/2026" ever did.
 */
function timeOfDay(completedAt: string | null): string {
  if (!completedAt)
    return ''

  const hour = new Date(completedAt).getHours()
  if (!Number.isFinite(hour))
    return ''

  if (hour < 5)
    return 'Night'
  if (hour < 12)
    return 'Morning'
  if (hour < 17)
    return 'Afternoon'
  if (hour < 21)
    return 'Evening'
  return 'Night'
}

/**
 * What the activity is called in the feed.
 *
 * In order of preference:
 *
 *  1. What the athlete wrote. A note is a title someone chose, and no rule
 *     here will ever beat "Marin Headlands long run".
 *  2. Where it happened. A trail name is the next most useful thing.
 *  3. When it happened, as a part of the day.
 *
 * The previous version skipped straight to `Trail Run, 9/9/2026` for anything
 * without a trail, which is a row in a database rather than a title — and it
 * repeated a date the feed had already shown as "3h ago" directly above it.
 */
function titleFor(
  activityType: string,
  trailName: string | null,
  completedAt: string | null,
  notes: string | null,
): string {
  const note = (notes ?? '').split('\n')[0]?.trim() ?? ''
  if (note)
    return note.length > MAX_TITLE_LENGTH ? `${note.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…` : note

  if (trailName)
    return `${activityType} at ${trailName}`

  const when = timeOfDay(completedAt)
  return when ? `${when} ${activityType}` : activityType
}

export default new Action({
  name: 'Activity Index',
  description: 'List activities (optionally filtered by user) for the feed',
  method: 'GET',

  async handle(request) {
    const userId = request.get<number>('user_id')
    const page = readPageParams(request, { defaultLimit: 100, maxLimit: 500 })
    const scope = String(request.get('scope') ?? 'all')
    const activityType = String(request.get('activity_type') ?? '')
    if (!['all', 'following'].includes(scope) || (activityType && !['Trail Run', 'Hike', 'Walk', 'Bike'].includes(activityType)))
      return response.json({ success: false, error: 'Invalid activity filter' }, 422)

    try {
      // The session drives visibility; `user_id` above filters the profile and
      // never grants viewer permissions.
      const viewerId = (await Auth.user().catch(() => null))?.id ?? null
      const [viewerFollowing, blockedIds] = await Promise.all([
        viewerId !== null
          ? safeQuery(() => Follow.where('follower_id', '=', viewerId).get(), []).then(rows => new Set(rows.map((f: any) => f.following_id)))
          : Promise.resolve(new Set<number>()),
        blockedUserIdsFor(viewerId),
      ])

      if (scope === 'following' && (viewerFollowing.size === 0 || (userId && !viewerFollowing.has(Number(userId))))) {
        return response.json({
          success: true,
          activities: [],
          meta: { offset: page.offset, limit: page.limit, total: 0, hasMore: false },
        })
      }

      // Push visibility and block filtering directly into SQL so SQLite returns
      // only the requested page slice and never loads the full activities table
      // into memory as the activity log grows.
      const positiveIds = (values: Iterable<number>): number[] =>
        [...values].map(Number).filter(id => Number.isSafeInteger(id) && id > 0)

      const clauses: string[] = []
      const visibilityClauses = [`COALESCE(activities.visibility, 'public') = 'public'`]
      const viewerInt = viewerId !== null && Number.isSafeInteger(Number(viewerId)) && Number(viewerId) > 0
        ? Number(viewerId)
        : null
      if (viewerInt !== null) {
        visibilityClauses.push(`activities.user_id = ${viewerInt}`)
        const followingIds = positiveIds(viewerFollowing)
        if (followingIds.length > 0)
          visibilityClauses.push(`(activities.visibility = 'followers' AND activities.user_id IN (${followingIds.join(',')}))`)
      }
      clauses.push(`(${visibilityClauses.join(' OR ')})`)

      const blockedList = positiveIds(blockedIds)
      if (blockedList.length > 0)
        clauses.push(`activities.user_id NOT IN (${blockedList.join(',')})`)

      const filterUserId = userId !== undefined && userId !== null && Number.isSafeInteger(Number(userId)) && Number(userId) > 0
        ? Number(userId)
        : null
      if (filterUserId !== null)
        clauses.push(`activities.user_id = ${filterUserId}`)
      else if (userId)
        clauses.push('1 = 0')

      if (activityType)
        clauses.push(`activities.activity_type = '${activityType}'`)

      if (scope === 'following') {
        const followingIds = positiveIds(viewerFollowing)
        clauses.push(followingIds.length > 0 ? `activities.user_id IN (${followingIds.join(',')})` : '1 = 0')
      }

      const whereSql = db.unsafe(clauses.join(' AND '))
      const [pageRows, countRows] = await Promise.all([
        safeQuery(
          () => db.sql`
            SELECT activities.id AS id
            FROM activities
            INNER JOIN users ON users.id = activities.user_id
            WHERE ${whereSql}
            ORDER BY activities.completed_at DESC
            LIMIT ${page.limit} OFFSET ${page.offset}
          `.execute(),
          [],
        ) as Promise<Array<{ id: number }>>,
        safeQuery(
          () => db.sql`
            SELECT COUNT(*) AS n
            FROM activities
            INNER JOIN users ON users.id = activities.user_id
            WHERE ${whereSql}
          `.execute(),
          [],
        ) as Promise<Array<{ n: number }>>,
      ])

      const pageIds = (pageRows ?? []).map(row => Number(row.id)).filter(id => Number.isInteger(id) && id > 0)
      const total = Math.max(pageIds.length, Number(countRows?.[0]?.n ?? 0) || 0)
      const meta = { offset: page.offset, limit: page.limit, total, hasMore: page.offset + pageIds.length < total }

      if (pageIds.length === 0)
        return response.json({ success: true, activities: [], meta })

      // Hydrate full activity rows, owners, trails, covers, privacy settings,
      // kudos, and photos ONLY for the requested page slice.
      const pageOrder = new Map(pageIds.map((id, i) => [id, i]))
      const rawPageRows = (await Activity.whereIn('id', pageIds).get()) ?? []
      const ownedRows = rawPageRows
        .filter((a: any) => pageOrder.has(Number(a.id)))
        .sort((a: any, b: any) => (pageOrder.get(Number(a.id)) ?? 0) - (pageOrder.get(Number(b.id)) ?? 0))

      const userIds = [...new Set(ownedRows.map((a: any) => a.user_id).filter(Boolean))]
      const trailIds = [...new Set(ownedRows.map((a: any) => a.trail_id).filter(Boolean))]
      const photoIds = ownedRows
        .map((a: any) => Number(a.id))
        .filter((id: number) => Number.isInteger(id) && id > 0)

      /*
       * Coerced and filtered before they reach `db.unsafe` below, which is the
       * only thing making this safe: nothing but a positive integer survives.
       *
       * `db.unsafe` rather than a plain interpolation, because `db.sql` binds
       * what it interpolates. `IN (${ids.join(',')})` becomes `IN (?)` with
       * the string "1,2,3", which equals no id at all — so a feed of one
       * activity showed its photo and a feed of two showed none, silently and
       * without an error.
       */
      const [users, trails, viewerKudos, hideMetres, photoRows] = await Promise.all([
        userIds.length ? safeQuery(() => User.whereIn('id', userIds).get(), []) : Promise.resolve([]),
        trailIds.length ? safeQuery(() => Trail.whereIn('id', trailIds).get(), []) : Promise.resolve([]),
        viewerId === null
          ? Promise.resolve(new Set<number>())
          : safeQuery(() => Kudos.where('giver_id', '=', viewerId).whereIn('activity_id', pageIds).get(), [])
              .then(rows => new Set(rows.map((row: any) => Number(row.activity_id)))),
        hiddenEndMetres(userIds),
        photoIds.length
          ? safeQuery(() => db.sql`
              SELECT activity_id, uuid, user_id, width, height, position, created_at,
                     ROW_NUMBER() OVER (PARTITION BY activity_id ORDER BY position ASC, id ASC) AS rank,
                     COUNT(*) OVER (PARTITION BY activity_id) AS total
              FROM activity_photos
              WHERE status = 'visible' AND activity_id IN (${db.unsafe(photoIds.join(','))})
            `.execute(), []) as Promise<any[]>
          : Promise.resolve([]),
      ])

      const userName = new Map(users.map((u: any) => [u.id, u.name]))
      const userAvatar = new Map(users.map((u: any) => [u.id, avatarOf(u)]))
      const trailName = new Map(trails.map((t: any) => [t.id, t.name]))
      const trailGeometry = new Map(trails.map((t: any) => [t.id, t.geometry]))
      // What a post shows of the trail it was on: a card with its cover, the
      // park, how hard and how long — the way a trail app's feed links a run
      // to the place. Covers chosen as the catalog chooses them.
      const covered = trails.length > 0
        ? await withBestTrailCovers(trails.map((t: any) => ({ ...t })), 'thumb').catch(() => trails)
        : []
      const trailSummary = new Map(covered.map((t: any) => [t.id, {
        id: t.id,
        name: t.name,
        place: t.managed_by || t.location || '',
        ...trailGradeFields(t),
        distance: Number(t.distance) || 0,
        image: typeof t.image === 'string' && t.image ? t.image : null,
      }]))

      const previewContext = {
        viewerId,
        trailGeometry,
        hideMetres,
      }

      const firstPhoto = new Map<number, any>()
      for (const row of photoRows ?? []) {
        if (Number(row.rank) === 1)
          firstPhoto.set(Number(row.activity_id), row)
      }

      const activities = ownedRows.map((a: any) => {
        const tName = a.trail_id ? (trailName.get(a.trail_id) ?? null) : null
        return {
          id: a.id,
          userId: a.user_id,
          userName: userName.get(a.user_id),
          userAvatar: userAvatar.get(a.user_id) ?? null,
          trailId: a.trail_id,
          trailName: tName,
          trail: a.trail_id ? (trailSummary.get(a.trail_id) ?? null) : null,
          title: titleFor(a.activity_type, tName, a.completed_at, a.notes),
          activityType: a.activity_type,
          distance: a.distance,
          duration: a.duration,
          movingTime: a.moving_time ?? a.duration,
          pace: a.pace,
          elevationGain: a.elevation ?? 0,
          heartRateAvg: a.heart_rate_avg ?? null,
          heartRateMax: a.heart_rate_max ?? null,
          splits: parseSplits(a.splits),
          calories: estimateCalories({
            activityType: a.activity_type,
            distanceMiles: a.distance,
            movingTime: a.moving_time ?? a.duration,
            elevationGainFeet: a.elevation,
          }),
          kudosCount: a.kudos_count ?? 0,
          viewerKudosed: viewerKudos.has(Number(a.id)),
          route: activityRoutePreview(a, previewContext),
          notes: a.notes,
          hasGps: !!a.gpx_data,
          visibility: a.visibility ?? 'public',
          completedAt: a.completed_at,
          createdAt: a.created_at,
          ...ownIntegrity(a, viewerId),
          photo: firstPhoto.has(a.id)
            ? toActivityPhotoPayload(firstPhoto.get(a.id), viewerId === null ? null : Number(viewerId))
            : null,
          photoCount: Number(firstPhoto.get(a.id)?.total ?? 0),
        }
      })

      return response.json({ success: true, activities, meta })
    }
    catch (error) {
      console.error('[activities] index failed:', error)
      return response.json({ success: false, activities: [], error: 'Failed to fetch activities' }, 500)
    }
  },
})
