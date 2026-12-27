// GET /api/search?q=<query>&type=all|places|trails|athletes|clubs|events&limit=5
//
// Unified multi-domain search backed by SearchHQ (zig-search) with graceful
// fallback to SQLite/FTS5 and the local gazetteer/MapsHQ. Replaces five
// separate per-section requests on /search with one round trip while enforcing
// viewer privacy (blocked athletes, private clubs, club/private events).

import { Auth } from '@stacksjs/auth'
import { db } from '@stacksjs/orm'
import { searchAthletes } from '../../Support/athleteSearch'
import { withEdgeCache } from '../../Support/edgeCache'
import { eventDirectory } from '../../Support/eventDirectory'
import { searchPlacesConfigured } from '../../Support/placeSearch'
import { buildSuggestions, placeSuggestionsSql, suggestMatch, trailSuggestionsSql } from '../../Support/searchSuggest'
import { matchesText, textQuery } from '../../Support/textQuery'
import { loadViewerSearchMemberships, parseSearchScope, runUnifiedSearch } from '../../Support/unifiedSearch'

export default new Action({
  name: 'Unified Search',
  description: 'Search places, trails, athletes, clubs and events in one SearchHQ-powered request',
  method: 'GET',

  async handle(request) {
    const query = String(request.get('q') ?? '').trim().slice(0, 100)
    const scope = parseSearchScope(request.get('type'))
    const rawLimit = Number(request.get('limit'))
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), 20) : 5

    try {
      const viewerId = (await Auth.user().catch(() => null))?.id ?? null
      const runSqlParams = async (sql: string, params: unknown[] = []) => (await db.sql`${db.unsafe(sql, params)}`.execute() as any[]) ?? []
      const runSql = async (sql: string) => (await db.sql`${db.unsafe(sql)}`.execute() as any[]) ?? []
      const [blockedList, { memberClubIds, enteredEventIds }] = viewerId
        ? await Promise.all([
            blockedUserIdsFor(viewerId),
            loadViewerSearchMemberships(runSqlParams, viewerId),
          ])
        : [[], { memberClubIds: new Set<number>(), enteredEventIds: new Set<number>() }]
      const blockedUserIds = new Set<number>(blockedList)

      const result = await runUnifiedSearch(query, {
        scope,
        limit,
        privacy: {
          viewerId,
          blockedUserIds,
          memberClubIds,
          enteredEventIds,
        },
        fallback: {
          async towns() {
            const answer = await searchPlacesConfigured(query, { limit: Math.min(limit, 5) })
            return answer.available ? answer.results : []
          },
          async suggestions() {
            const match = suggestMatch(query)
            const nameMatch = suggestMatch(query, 'name')
            if (!match || !nameMatch)
              return []
            const [places, trails] = await Promise.all([
              db.sql`${db.unsafe(placeSuggestionsSql(match))}`.execute().catch(() => []),
              db.sql`${db.unsafe(trailSuggestionsSql(nameMatch))}`.execute().catch(() => []),
            ])
            return buildSuggestions(places as any[], trails as any[])
          },
          async athletes() {
            const { athletes, meta } = await searchAthletes(runSqlParams, {
              text: query,
              blocked: blockedUserIds,
              near: null,
              page: { limit, offset: 0 },
            })
            return { items: athletes, total: meta.total }
          },
          async clubs() {
            const q = textQuery(query)
            const memberCsv = [...memberClubIds].filter(id => Number.isSafeInteger(id) && id > 0).join(',')
            const visibilitySql = db.unsafe(memberCsv ? `(is_private = 0 OR is_private IS NULL OR id IN (${memberCsv}))` : `(is_private = 0 OR is_private IS NULL)`)
            const rows = ((await db.sql`
              SELECT id, name, location, is_private FROM clubs WHERE ${visibilitySql}
            `.execute().catch(() => [])) as any[])
              .filter((c: any) => matchesText(q, c.name, c.location))
            const clubIds = rows.map((c: any) => Number(c.id))
            const counts = new Map<number, number>()
            if (clubIds.length > 0) {
              const memberCounts = await db.sql`SELECT club_id, COUNT(*) AS members FROM club_members GROUP BY club_id`.execute().catch(() => []) as Array<{ club_id: number, members: number }>
              for (const row of memberCounts ?? [])
                counts.set(Number(row.club_id), Number(row.members) || 0)
            }
            const items = rows
              .map((c: any) => ({
                id: Number(c.id),
                name: c.name,
                location: c.location,
                memberCount: counts.get(Number(c.id)) ?? 0,
              }))
              .sort((a, b) => b.memberCount - a.memberCount || a.id - b.id)
            return { items: items.slice(0, limit), total: items.length }
          },
          async events() {
            const { events, meta } = await eventDirectory(runSql, {
              viewer: viewerId,
              query: textQuery(query),
            }, { limit, offset: 0 })
            return { items: events, total: meta.total }
          },
        },
      })

      return withEdgeCache(request, response.json({
        success: true,
        ...result,
      }), 'list', !viewerId)
    }
    catch (error) {
      console.error('[search] unified search failed:', error)
      return response.json({ success: false, error: 'Failed to search' }, 500)
    }
  },
})
