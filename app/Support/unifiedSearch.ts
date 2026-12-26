/**
 * SearchHQ-powered search helpers for every search surface in Wildloop:
 *
 * - `suggestWithSearchhq` -> `/api/search/suggest` (places, regions, trails)
 * - `searchTrailsWithSearchhq` -> `/api/trails?q=` (typo-tolerant trail search + facets)
 * - `searchAthletesWithSearchhq` -> `/api/users/search?q=` (typo-tolerant athlete search)
 * - `searchClubsWithSearchhq` -> `/api/clubs?q=` (typo-tolerant club search)
 * - `searchEventsWithSearchhq` -> `/api/events?q=` (typo-tolerant event search)
 * - `unifiedSearch` -> `/api/search` (single multi-collection SearchHQ request
 *   with per-section privacy filtering and SQLite/FTS5 fallback)
 *
 * Every function returns `null` when SearchHQ is unconfigured, cooling down, or
 * unreachable so existing SQLite/FTS5 endpoints remain 100% resilient.
 */

import type { SearchGroups } from '../../resources/functions/search-results'
import type { SearchhqDeps, SearchhqFacetValue, TrailSearchFilters } from './searchhq'
import type { PlaceRow, Suggestion, TrailRow } from './searchSuggest'
import { groupSearchResults } from '../../resources/functions/search-results'
import {
  buildTrailSearchFilter,
  buildTrailSearchSort,
  escapeFilterValue,
  multiSearchCollections,
  searchCollection,
} from './searchhq'
import { buildSuggestions, MAX_PLACES, MAX_TRAILS, MIN_QUERY_LENGTH } from './searchSuggest'

export type UnifiedSearchScope = 'all' | 'places' | 'trails' | 'athletes' | 'clubs' | 'events'

const VALID_SCOPES = new Set<UnifiedSearchScope>(['all', 'places', 'trails', 'athletes', 'clubs', 'events'])

export function parseSearchScope(raw: unknown): UnifiedSearchScope {
  const value = String(raw ?? 'all').trim().toLowerCase() as UnifiedSearchScope
  return VALID_SCOPES.has(value) ? value : 'all'
}

/**
 * Autocomplete suggestions powered by SearchHQ (`search_places` + `trails`).
 * Returns `null` when SearchHQ is unavailable so the caller falls back to FTS5.
 */
export async function suggestWithSearchhq(
  query: string,
  deps: SearchhqDeps = {},
): Promise<Suggestion[] | null> {
  const trimmed = String(query ?? '').trim()
  if (trimmed.length < MIN_QUERY_LENGTH)
    return []

  const results = await multiSearchCollections({
    search_places: {
      q: trimmed,
      limit: MAX_PLACES,
      sort: '-trail_count',
      typos: 1,
    },
    trails: {
      q: trimmed,
      limit: MAX_TRAILS * 4,
      typos: 1,
    },
  }, deps)

  const placesRes = results.search_places ?? null
  const trailsRes = results.trails ?? null
  if (!placesRes && !trailsRes)
    return null

  const places: PlaceRow[] = (placesRes?.hits ?? []).map(hit => ({
    kind: String(hit.document.kind ?? 'place'),
    label: String(hit.document.label ?? ''),
    state: hit.document.state ? String(hit.document.state) : null,
    country: hit.document.country ? String(hit.document.country) : null,
    trail_count: Number(hit.document.trail_count ?? 0) || 0,
  }))

  const trails: TrailRow[] = (trailsRes?.hits ?? [])
    .map(hit => ({
      id: Number(hit.document.id),
      name: String(hit.document.name ?? ''),
      location: hit.document.location ? String(hit.document.location) : null,
      state: hit.document.state ? String(hit.document.state) : null,
    }))
    .filter(row => Number.isFinite(row.id) && row.id > 0 && row.name.length > 0)

  return buildSuggestions(places, trails)
}

export interface SearchhqTrailMatch {
  ids: number[]
  total: number
  facets?: Record<string, SearchhqFacetValue[]>
  tookMs: number
}

/**
 * Search trails through SearchHQ with full filter, sort, geo-box and facet
 * pushdown. Returns `null` when SearchHQ is unavailable or unindexed.
 */
export async function searchTrailsWithSearchhq(
  query: string,
  options: {
    filters: TrailSearchFilters
    sort?: string | null
    origin?: { lat: number, lng: number } | null
    limit: number
    offset: number
    facets?: string[]
  },
  deps: SearchhqDeps = {},
): Promise<SearchhqTrailMatch | null> {
  const trimmed = String(query ?? '').trim()
  if (!trimmed)
    return null

  const res = await searchCollection('trails', {
    q: trimmed,
    limit: options.limit,
    offset: options.offset,
    filter: buildTrailSearchFilter(options.filters),
    sort: buildTrailSearchSort(options.sort, options.origin),
    facets: options.facets ?? ['difficulty', 'route_type', 'country'],
    typos: 1,
  }, deps)

  if (!res)
    return null

  const ids = res.hits
    .map(hit => Number(hit.document.id))
    .filter(id => Number.isInteger(id) && id > 0)

  return {
    ids,
    total: res.found,
    facets: res.facets,
    tookMs: res.tookMs,
  }
}

export interface SearchhqIdMatch {
  ids: number[]
  total: number
  tookMs: number
}

/** Search athletes through SearchHQ (`athletes` collection). */
export async function searchAthletesWithSearchhq(
  query: string,
  options: { limit: number, offset: number },
  deps: SearchhqDeps = {},
): Promise<SearchhqIdMatch | null> {
  const trimmed = String(query ?? '').trim()
  if (trimmed.length < MIN_QUERY_LENGTH)
    return null

  const res = await searchCollection('athletes', {
    q: trimmed,
    limit: options.limit,
    offset: options.offset,
    typos: 1,
  }, deps)

  if (!res)
    return null

  const ids = res.hits
    .map(hit => Number(hit.document.id))
    .filter(id => Number.isInteger(id) && id > 0)

  return { ids, total: res.found, tookMs: res.tookMs }
}

/** Search clubs through SearchHQ (`clubs` collection). */
export async function searchClubsWithSearchhq(
  query: string,
  options: { limit: number, offset: number },
  deps: SearchhqDeps = {},
): Promise<SearchhqIdMatch | null> {
  const trimmed = String(query ?? '').trim()
  if (!trimmed)
    return null

  const res = await searchCollection('clubs', {
    q: trimmed,
    limit: options.limit,
    offset: options.offset,
    typos: 1,
  }, deps)

  if (!res)
    return null

  const ids = res.hits
    .map(hit => Number(hit.document.id))
    .filter(id => Number.isInteger(id) && id > 0)

  return { ids, total: res.found, tookMs: res.tookMs }
}

/** Search events through SearchHQ (`events` collection). */
export async function searchEventsWithSearchhq(
  query: string,
  options: {
    type?: string | null
    status?: string | null
    clubId?: number | null
    limit: number
    offset: number
  },
  deps: SearchhqDeps = {},
): Promise<SearchhqIdMatch | null> {
  const trimmed = String(query ?? '').trim()
  if (!trimmed)
    return null

  const clauses: string[] = []
  if (options.type)
    clauses.push(`event_type = ${escapeFilterValue(options.type)}`)
  if (options.status)
    clauses.push(`status = ${escapeFilterValue(options.status)}`)
  if (options.clubId && Number.isInteger(options.clubId) && options.clubId > 0)
    clauses.push(`club_id = ${options.clubId}`)

  const res = await searchCollection('events', {
    q: trimmed,
    limit: options.limit,
    offset: options.offset,
    filter: clauses.length ? clauses.join(' AND ') : undefined,
    typos: 1,
  }, deps)

  if (!res)
    return null

  const ids = res.hits
    .map(hit => Number(hit.document.id))
    .filter(id => Number.isInteger(id) && id > 0)

  return { ids, total: res.found, tookMs: res.tookMs }
}

export interface UnifiedSearchTotals {
  places: number
  trails: number
  athletes: number
  clubs: number
  events: number
}

export interface UnifiedSearchFallback {
  towns: () => Promise<any[]>
  suggestions: () => Promise<Suggestion[]>
  athletes: () => Promise<{ items: any[], total: number }>
  clubs: () => Promise<{ items: any[], total: number }>
  events: () => Promise<{ items: any[], total: number }>
}

export interface UnifiedSearchPrivacy {
  blockedUserIds: ReadonlySet<number>
  memberClubIds: ReadonlySet<number>
  enteredEventIds: ReadonlySet<number>
  viewerId: number | null
}

/** Load the viewer's club memberships and event entries for privacy filtering. */
export async function loadViewerSearchMemberships(
  run: (sql: string, params?: unknown[]) => Promise<any[]>,
  viewerId: number | null,
): Promise<{ memberClubIds: Set<number>, enteredEventIds: Set<number> }> {
  const memberClubIds = new Set<number>()
  const enteredEventIds = new Set<number>()
  if (!viewerId)
    return { memberClubIds, enteredEventIds }

  const [clubRows, entrantRows] = await Promise.all([
    run('SELECT club_id FROM club_members WHERE user_id = ?', [viewerId]).catch(() => []),
    run('SELECT event_id FROM event_entrants WHERE user_id = ?', [viewerId]).catch(() => []),
  ])
  for (const row of clubRows ?? [])
    memberClubIds.add(Number(row.club_id))
  for (const row of entrantRows ?? [])
    enteredEventIds.add(Number(row.event_id))
  return { memberClubIds, enteredEventIds }
}

export interface UnifiedSearchResult {
  query: string
  scope: UnifiedSearchScope
  engine: 'searchhq' | 'sqlite'
  tookMs: number
  groups: SearchGroups
  totals: UnifiedSearchTotals
}

/**
 * Execute one unified search across places, trails, athletes, clubs and events.
 *
 * Uses SearchHQ across all five collections in parallel when configured, enforces
 * viewer privacy (blocked athletes, private clubs, club/private events), and
 * falls back cleanly per domain when SearchHQ is unavailable or not yet indexed.
 */
export async function runUnifiedSearch(
  query: string,
  options: {
    scope?: UnifiedSearchScope
    limit?: number
    privacy: UnifiedSearchPrivacy
    fallback: UnifiedSearchFallback
  },
  deps: SearchhqDeps = {},
): Promise<UnifiedSearchResult> {
  const started = (deps.now ?? Date.now)()
  const trimmed = String(query ?? '').trim()
  const scope = options.scope ?? 'all'
  const limit = Math.max(1, Math.min(options.limit ?? 5, 20))

  if (trimmed.length < MIN_QUERY_LENGTH) {
    return {
      query: trimmed,
      scope,
      engine: 'sqlite',
      tookMs: 0,
      groups: { places: [], trails: [], athletes: [], clubs: [], events: [] },
      totals: { places: 0, trails: 0, athletes: 0, clubs: 0, events: 0 },
    }
  }

  const want = (section: Exclude<UnifiedSearchScope, 'all'>): boolean => scope === 'all' || scope === section

  const searchhqQueries: Parameters<typeof multiSearchCollections>[0] = {}
  if (want('places'))
    searchhqQueries.search_places = { q: trimmed, limit: Math.max(MAX_PLACES, limit), sort: '-trail_count', typos: 1 }
  if (want('trails'))
    searchhqQueries.trails = { q: trimmed, limit: Math.max(MAX_TRAILS * 3, limit * 3), typos: 1 }
  if (want('athletes'))
    searchhqQueries.athletes = { q: trimmed, limit: limit + options.privacy.blockedUserIds.size, typos: 1 }
  if (want('clubs'))
    searchhqQueries.clubs = { q: trimmed, limit: limit * 2, typos: 1 }
  if (want('events'))
    searchhqQueries.events = { q: trimmed, limit: limit * 2, typos: 1 }

  const [shq, towns] = await Promise.all([
    multiSearchCollections(searchhqQueries, deps),
    want('places') ? options.fallback.towns().catch(() => []) : Promise.resolve([]),
  ])

  const anySearchhqHit = Object.values(shq).some(result => result !== null && result !== undefined)
  let usedSearchhq = false

  // Places + Trails suggestions
  let suggestions: Suggestion[] = []
  let placesTotal = towns.length
  let trailsTotal = 0
  if (want('places') || want('trails')) {
    const placesRes = want('places') ? (shq.search_places ?? null) : null
    const trailsRes = want('trails') ? (shq.trails ?? null) : null
    if (placesRes || trailsRes) {
      usedSearchhq = true
      const places: PlaceRow[] = (placesRes?.hits ?? []).map(hit => ({
        kind: String(hit.document.kind ?? 'place'),
        label: String(hit.document.label ?? ''),
        state: hit.document.state ? String(hit.document.state) : null,
        country: hit.document.country ? String(hit.document.country) : null,
        trail_count: Number(hit.document.trail_count ?? 0) || 0,
      }))
      const trails: TrailRow[] = (trailsRes?.hits ?? [])
        .map(hit => ({
          id: Number(hit.document.id),
          name: String(hit.document.name ?? ''),
          location: hit.document.location ? String(hit.document.location) : null,
          state: hit.document.state ? String(hit.document.state) : null,
        }))
        .filter(row => Number.isFinite(row.id) && row.id > 0 && row.name.length > 0)
      suggestions = buildSuggestions(places, trails)
      placesTotal += placesRes?.found ?? 0
      trailsTotal = trailsRes?.found ?? 0
    }
    else {
      suggestions = await options.fallback.suggestions().catch(() => [])
      placesTotal += suggestions.filter(s => s.kind === 'region' || s.kind === 'place').length
      trailsTotal = suggestions.filter(s => s.kind === 'trail').length
    }
  }

  // Athletes (filter out blocked users)
  let athletes: any[] = []
  let athletesTotal = 0
  if (want('athletes')) {
    const res = shq.athletes ?? null
    if (res) {
      usedSearchhq = true
      const visible = res.hits
        .map(hit => hit.document)
        .filter(doc => !options.privacy.blockedUserIds.has(Number(doc.id)))
      athletes = visible.slice(0, limit).map(doc => ({
        id: Number(doc.id),
        name: String(doc.name ?? ''),
        avatar: doc.avatar ? String(doc.avatar) : null,
        activityCount: Number(doc.activity_count ?? 0) || 0,
        followerCount: Number(doc.follower_count ?? 0) || 0,
      }))
      athletesTotal = Math.max(athletes.length, res.found - (res.hits.length - visible.length))
    }
    else {
      const fb = await options.fallback.athletes().catch(() => ({ items: [], total: 0 }))
      athletes = fb.items.slice(0, limit)
      athletesTotal = fb.total
    }
  }

  // Clubs (private clubs only visible to members)
  let clubs: any[] = []
  let clubsTotal = 0
  if (want('clubs')) {
    const res = shq.clubs ?? null
    if (res) {
      usedSearchhq = true
      const visible = res.hits
        .map(hit => hit.document)
        .filter(doc => !Number(doc.is_private) || options.privacy.memberClubIds.has(Number(doc.id)))
      clubs = visible.slice(0, limit).map(doc => ({
        id: Number(doc.id),
        name: String(doc.name ?? ''),
        location: doc.location ? String(doc.location) : null,
        memberCount: Number(doc.member_count ?? 0) || 0,
      }))
      clubsTotal = Math.max(clubs.length, res.found - (res.hits.length - visible.length))
    }
    else {
      const fb = await options.fallback.clubs().catch(() => ({ items: [], total: 0 }))
      clubs = fb.items.slice(0, limit)
      clubsTotal = fb.total
    }
  }

  // Events (visibility: public, host, club member, or entrant)
  let events: any[] = []
  let eventsTotal = 0
  if (want('events')) {
    const res = shq.events ?? null
    if (res) {
      usedSearchhq = true
      const visible = res.hits
        .map(hit => hit.document)
        .filter((doc) => {
          const visibility = String(doc.visibility ?? 'public')
          if (visibility === 'public')
            return true
          if (options.privacy.viewerId === null)
            return false
          if (Number(doc.host_id) === options.privacy.viewerId)
            return true
          if (visibility === 'club')
            return options.privacy.memberClubIds.has(Number(doc.club_id))
          return options.privacy.enteredEventIds.has(Number(doc.id))
        })
      events = visible.slice(0, limit).map(doc => ({
        id: Number(doc.id),
        name: String(doc.name ?? ''),
        location: doc.location ? String(doc.location) : null,
        status: String(doc.status ?? 'scheduled'),
        startTime: doc.start_time ? String(doc.start_time) : undefined,
      }))
      eventsTotal = Math.max(events.length, res.found - (res.hits.length - visible.length))
    }
    else {
      const fb = await options.fallback.events().catch(() => ({ items: [], total: 0 }))
      events = fb.items.slice(0, limit)
      eventsTotal = fb.total
    }
  }

  const groups = groupSearchResults({
    towns: want('places') ? towns : [],
    suggestions: suggestions.filter(s => (s.kind === 'trail' ? want('trails') : want('places'))),
    athletes,
    clubs,
    events,
  })

  return {
    query: trimmed,
    scope,
    engine: anySearchhqHit && usedSearchhq ? 'searchhq' : 'sqlite',
    tookMs: Math.max(0, Math.round((deps.now ?? Date.now)() - started)),
    groups,
    totals: {
      places: want('places') ? Math.max(groups.places.length, placesTotal) : 0,
      trails: want('trails') ? Math.max(groups.trails.length, trailsTotal) : 0,
      athletes: want('athletes') ? athletesTotal : 0,
      clubs: want('clubs') ? clubsTotal : 0,
      events: want('events') ? eventsTotal : 0,
    },
  }
}
