import { describe, expect, it } from 'bun:test'
import { resolveSearchhqConfig } from '../../app/Support/searchhq'
import {
  parseSearchScope,
  runUnifiedSearch,
  searchAthletesWithSearchhq,
  searchClubsWithSearchhq,
  searchEventsWithSearchhq,
  searchTrailsWithSearchhq,
  suggestWithSearchhq,
} from '../../app/Support/unifiedSearch'

const ENABLED_CFG = resolveSearchhqConfig({
  SEARCHHQ_KEY: 'shq_write',
  SEARCHHQ_READ_KEY: 'shq_read',
})

const DISABLED_CFG = resolveSearchhqConfig({})

describe('parseSearchScope', () => {
  it('accepts known scopes and defaults unknown values to all', () => {
    expect(parseSearchScope('trails')).toBe('trails')
    expect(parseSearchScope('PLACES')).toBe('places')
    expect(parseSearchScope('athletes')).toBe('athletes')
    expect(parseSearchScope('clubs')).toBe('clubs')
    expect(parseSearchScope('events')).toBe('events')
    expect(parseSearchScope('bogus')).toBe('all')
    expect(parseSearchScope(undefined)).toBe('all')
  })
})

describe('suggestWithSearchhq', () => {
  it('combines places and deduped trails from SearchHQ', async () => {
    const fakeFetch = (async (input: any) => {
      const url = String(input)
      if (url.includes('/collections/search_places/search')) {
        return Response.json({
          found: 1,
          hits: [{ document: { kind: 'place', label: 'Yosemite Valley, CA', state: 'CA', country: 'US', trail_count: 42 } }],
        })
      }
      if (url.includes('/collections/trails/search')) {
        return Response.json({
          found: 2,
          hits: [
            { document: { id: '10', name: 'Mist Trail', location: 'Yosemite Valley, CA', state: 'CA' } },
            { document: { id: '11', name: 'Mist Trail', location: 'California', state: 'CA' } },
          ],
        })
      }
      return Response.json({ found: 0, hits: [] })
    }) as typeof fetch

    const suggestions = await suggestWithSearchhq('yosemtie', { config: ENABLED_CFG, fetch: fakeFetch, log: () => {} })
    expect(suggestions).toEqual([
      { kind: 'place', label: 'Yosemite Valley, CA', detail: '42 trails', href: '/trails?q=Yosemite%20Valley%2C%20CA' },
      { kind: 'trail', label: 'Mist Trail', detail: 'Yosemite Valley, CA', href: '/trail/10' },
    ])
  })

  it('returns null when SearchHQ is disabled so callers fall back to FTS5', async () => {
    expect(await suggestWithSearchhq('yosemite', { config: DISABLED_CFG })).toBeNull()
  })
})

describe('collection-specific SearchHQ query helpers', () => {
  it('searches trails with filters, sort and facets', async () => {
    let body: any = null
    const fakeFetch = (async (_input: any, init: any) => {
      body = JSON.parse(String(init.body))
      return Response.json({
        found: 1,
        hits: [{ document: { id: '99' } }],
        facets: [{ column: 'difficulty', values: [{ value: 'hard', count: 1 }] }],
      })
    }) as typeof fetch

    const res = await searchTrailsWithSearchhq('angls', {
      filters: { country: 'US', difficulty: 'hard' },
      sort: 'rating',
      limit: 20,
      offset: 0,
    }, { config: ENABLED_CFG, fetch: fakeFetch, log: () => {} })

    expect(body).toMatchObject({
      q: 'angls',
      filter: 'country = "US" AND whole_difficulty = "hard"',
      sort: '-rating,-review_count',
      typos: 1,
    })
    expect(res?.ids).toEqual([99])
    expect(res?.total).toBe(1)
    expect(res?.facets?.difficulty).toEqual([{ value: 'hard', count: 1 }])
  })

  it('searches athletes, clubs, and filtered events', async () => {
    const payloads: Record<string, any> = {}
    const fakeFetch = (async (input: any, init: any) => {
      const url = String(input)
      payloads[url] = JSON.parse(String(init.body))
      if (url.includes('/athletes/'))
        return Response.json({ found: 1, hits: [{ document: { id: '5' } }] })
      if (url.includes('/clubs/'))
        return Response.json({ found: 1, hits: [{ document: { id: '2' } }] })
      return Response.json({ found: 1, hits: [{ document: { id: '9' } }] })
    }) as typeof fetch

    const athletes = await searchAthletesWithSearchhq('marta', { limit: 10, offset: 0 }, { config: ENABLED_CFG, fetch: fakeFetch, log: () => {} })
    const clubs = await searchClubsWithSearchhq('dawn', { limit: 10, offset: 0 }, { config: ENABLED_CFG, fetch: fakeFetch, log: () => {} })
    const events = await searchEventsWithSearchhq('sunrise', { type: 'backyard', status: 'live', clubId: 2, limit: 10, offset: 0 }, { config: ENABLED_CFG, fetch: fakeFetch, log: () => {} })

    expect(athletes?.ids).toEqual([5])
    expect(clubs?.ids).toEqual([2])
    expect(events?.ids).toEqual([9])
    expect(payloads['https://pool.searchhq.org/v1/collections/events/search'].filter).toBe(
      'event_type = "backyard" AND status = "live" AND club_id = 2',
    )
  })
})

describe('runUnifiedSearch', () => {
  const emptyFallback = {
    towns: async () => [],
    suggestions: async () => [],
    athletes: async () => ({ items: [], total: 0 }),
    clubs: async () => ({ items: [], total: 0 }),
    events: async () => ({ items: [], total: 0 }),
  }

  it('queries SearchHQ across all domains and enforces viewer privacy rules', async () => {
    const fakeFetch = (async (input: any) => {
      const url = String(input)
      if (url.includes('/search_places/')) {
        return Response.json({
          found: 1,
          hits: [{ document: { kind: 'place', label: 'San Diego, CA', state: 'CA', country: 'US', trail_count: 15 } }],
        })
      }
      if (url.includes('/trails/')) {
        return Response.json({
          found: 1,
          hits: [{ document: { id: '7', name: 'Cowles Mountain', location: 'San Diego, CA', state: 'CA' } }],
        })
      }
      if (url.includes('/athletes/')) {
        return Response.json({
          found: 2,
          hits: [
            { document: { id: '5', name: 'Marta Keller', activity_count: 8, follower_count: 3 } },
            { document: { id: '6', name: 'Blocked Runner', activity_count: 2, follower_count: 1 } },
          ],
        })
      }
      if (url.includes('/clubs/')) {
        return Response.json({
          found: 2,
          hits: [
            { document: { id: '2', name: 'Dawn Patrol', location: 'San Diego, CA', is_private: 0, member_count: 12 } },
            { document: { id: '3', name: 'Secret Club', location: 'San Diego, CA', is_private: 1, member_count: 4 } },
          ],
        })
      }
      if (url.includes('/events/')) {
        return Response.json({
          found: 3,
          hits: [
            { document: { id: '9', name: 'Sunrise 10k', location: 'San Diego, CA', status: 'scheduled', visibility: 'public', host_id: 1, club_id: 0, start_time: '2026-11-02T09:00:00.000Z' } },
            { document: { id: '10', name: 'Club Only Run', location: 'San Diego, CA', status: 'scheduled', visibility: 'club', host_id: 1, club_id: 2, start_time: '2026-11-02T09:00:00.000Z' } },
            { document: { id: '11', name: 'Private Invites', location: 'San Diego, CA', status: 'scheduled', visibility: 'private', host_id: 99, club_id: 0, start_time: '2026-11-02T09:00:00.000Z' } },
          ],
        })
      }
      return Response.json({ found: 0, hits: [] })
    }) as typeof fetch

    const result = await runUnifiedSearch('san diego', {
      scope: 'all',
      limit: 5,
      privacy: {
        viewerId: 42,
        blockedUserIds: new Set([6]),
        memberClubIds: new Set([2]),
        enteredEventIds: new Set(),
      },
      fallback: emptyFallback,
    }, { config: ENABLED_CFG, fetch: fakeFetch, log: () => {} })

    expect(result.engine).toBe('searchhq')
    expect(result.groups.places.map(p => p.label)).toEqual(['San Diego, CA'])
    expect(result.groups.trails.map(t => t.label)).toEqual(['Cowles Mountain'])
    expect(result.groups.athletes.map(a => a.label)).toEqual(['Marta Keller'])
    expect(result.groups.clubs.map(c => c.label)).toEqual(['Dawn Patrol'])
    expect(result.groups.events.map(e => e.label)).toEqual(['Sunrise 10k', 'Club Only Run'])
  })

  it('falls back to SQLite/FTS5 when SearchHQ is disabled', async () => {
    const result = await runUnifiedSearch('boulder', {
      scope: 'all',
      limit: 5,
      privacy: {
        viewerId: null,
        blockedUserIds: new Set(),
        memberClubIds: new Set(),
        enteredEventIds: new Set(),
      },
      fallback: {
        ...emptyFallback,
        suggestions: async () => [{ kind: 'trail', label: 'Mount Sanitas', detail: 'Boulder, CO', href: '/trail/1' }],
        athletes: async () => ({ items: [{ id: 1, name: 'Boulder Runner', activityCount: 4, followerCount: 2 }], total: 1 }),
      },
    }, { config: DISABLED_CFG })

    expect(result.engine).toBe('sqlite')
    expect(result.groups.trails.map(t => t.label)).toEqual(['Mount Sanitas'])
    expect(result.groups.athletes.map(a => a.label)).toEqual(['Boulder Runner'])
  })
})
