// Auth is imported explicitly: it is NOT in the API server bundle's auto-imports,
// so `Auth.user()` threw "Auth.user is not a function" at runtime in production
// while type-checking clean against the declarations. `db` is imported the way
// the other raw-SQL actions import it; everything else here is auto-imported
// as usual.
//
// GET /api/users/search?q= - find athletes by name (#971). With a query of
// 2+ characters it's a case-insensitive LIKE search; with no/shorter query it
// returns the most active athletes as a discover list. Public read; response
// includes enough stats to render discover cards without extra calls.

import { Auth } from '@stacksjs/auth'
import { db } from '@stacksjs/orm'
import { idList, isNameSearch, searchAthletes, toAthlete } from '../../Support/athleteSearch'
import { athletesLivingNear, readOrigin } from '../../Support/athletesNear'
import { searchAthletesWithSearchhq } from '../../Support/unifiedSearch'

export default new Action({
  name: 'User Search',
  description: 'Search athletes by name (discover list when no query)',
  method: 'GET',

  async handle(request) {
    const qRaw = request.get<string>('q')
    const q = typeof qRaw === 'string' ? qRaw.trim() : ''

    try {
      const viewerId = (await Auth.user().catch(() => null))?.id ?? null
      const blockedIds = await blockedUserIdsFor(viewerId)
      const blockedSet = new Set<number>(blockedIds)
      const run = async (sql: string, params: unknown[] = []) => (await db.sql`${db.unsafe(sql, params)}`.execute() as any[]) ?? []
      const page = readPageParams(request, { defaultLimit: 20, maxLimit: 50 })

      // Name searches ask SearchHQ first (typo-tolerant, ranked by relevance
      // and activity) and hydrate live counts from SQLite. Discover mode (no
      // query) and offline fallbacks stay on SQLite.
      if (isNameSearch(q)) {
        const shq = await searchAthletesWithSearchhq(q, {
          limit: page.limit + blockedSet.size,
          offset: page.offset,
        })
        if (shq !== null) {
          const visibleIds = shq.ids.filter(id => !blockedSet.has(id)).slice(0, page.limit)
          const list = idList(visibleIds)
          let athletes: ReturnType<typeof toAthlete>[] = []
          if (list) {
            const rows = await run(`
              SELECT u.id AS id, u.name AS name, u.avatar AS avatar,
                0 AS near_you,
                (SELECT COUNT(*) FROM activities a WHERE a.user_id = u.id) AS activity_count,
                COALESCE(f.followers, 0) AS follower_count,
                COALESCE(ts.total_territories_owned, 0) AS territories_owned,
                COALESCE(ts.total_area_owned, 0) AS total_area_owned
              FROM users u
              LEFT JOIN (SELECT following_id, COUNT(*) AS followers FROM follows GROUP BY following_id) f ON f.following_id = u.id
              LEFT JOIN territory_stats ts ON ts.user_id = u.id
              WHERE u.id IN (${list})
            `.trim())
            const byId = new Map(rows.map((row: any) => [Number(row.id), toAthlete(row)]))
            athletes = visibleIds.map(id => byId.get(id)).filter((a): a is ReturnType<typeof toAthlete> => Boolean(a))
          }
          const total = Math.max(athletes.length, shq.total - (shq.ids.length - visibleIds.length))
          return response.json({
            success: true,
            athletes,
            meta: {
              offset: page.offset,
              limit: page.limit,
              total,
              hasMore: page.offset + athletes.length < total,
              query: q,
              engine: 'searchhq',
            },
          })
        }
      }

      // Discover mode can be asked from somewhere (`?lat=&lng=`, the same
      // coarse fix the catalog opens on). Athletes whose public profile town
      // is near it come first. Only a yes/no goes back: nobody's coordinates
      // or distance from the viewer leave the server.
      const from = isNameSearch(q) ? null : readOrigin(request)
      const near = from ? await athletesLivingNear(run, from) : null

      // Counted, ordered and paged in SQL (see athleteSearch), so meta.total
      // and hasMore are the real match count (#978) without loading every
      // athlete and every activity they ever recorded.
      const { athletes, meta } = await searchAthletes(run, {
        text: q,
        blocked: blockedIds,
        near,
        page,
      })
      return response.json({ success: true, athletes, meta: { ...meta, query: q } })
    }
    catch (error) {
      console.error('[users] search failed:', error)
      return response.json({ success: false, error: 'Failed to search users' }, 500)
    }
  },
})
