import { afterEach, describe, expect, it } from 'bun:test'
import {
  buildTrailSearchFilter,
  buildTrailSearchSort,
  collectionName,
  ensureCollection,
  escapeFilterValue,
  pushSynonyms,
  reportSearchhqIndexSync,
  resetSearchhqState,
  resolveSearchhqConfig,
  searchCollection,
  searchhqHealth,
  swapCollectionAlias,
  toAthleteSearchDoc,
  toClubSearchDoc,
  toEventSearchDoc,
  toPlaceSearchDoc,
  toTrailSearchDoc,
  upsertDocuments,
  WILDLOOP_TRAIL_SYNONYMS,
} from '../../app/Support/searchhq'

afterEach(() => {
  resetSearchhqState()
})

describe('resolveSearchhqConfig', () => {
  it('stays disabled when no key or explicit host/url is set', () => {
    const cfg = resolveSearchhqConfig({})
    expect(cfg.enabled).toBe(false)
    expect(cfg.baseUrl).toBe('')
  })

  it('defaults to https://pool.searchhq.org when SEARCHHQ_KEY is provided', () => {
    const cfg = resolveSearchhqConfig({
      SEARCHHQ_KEY: 'shq_ingest_123',
      SEARCHHQ_READ_KEY: 'shq_read_456',
    })
    expect(cfg.enabled).toBe(true)
    expect(cfg.baseUrl).toBe('https://pool.searchhq.org')
    expect(cfg.writeKey).toBe('shq_ingest_123')
    expect(cfg.readKey).toBe('shq_read_456')
    expect(cfg.namespace).toBe('')
  })

  it('respects explicit ZIG_SEARCH_URL and index prefix', () => {
    const cfg = resolveSearchhqConfig({
      ZIG_SEARCH_URL: 'http://127.0.0.1:8108/',
      ZIG_SEARCH_API_KEY: 'local-key',
      SEARCHHQ_INDEX_PREFIX: 'staging_',
    })
    expect(cfg.enabled).toBe(true)
    expect(cfg.baseUrl).toBe('http://127.0.0.1:8108')
    expect(collectionName('trails', cfg)).toBe('staging_trails')
  })

  it('omits default https port when ZIG_SEARCH_PROTOCOL is https', () => {
    const cfg = resolveSearchhqConfig({
      ZIG_SEARCH_PROTOCOL: 'https',
      ZIG_SEARCH_HOST: 'search.wildloop.org',
      ZIG_SEARCH_API_KEY: 'secret',
    })
    expect(cfg.baseUrl).toBe('https://search.wildloop.org')
  })

  it('enables SearchHQ when SEARCHHQ_KEY is set even if legacy SEARCH_ENGINE_DRIVER=meilisearch remains', () => {
    const cfg = resolveSearchhqConfig({
      SEARCH_ENGINE_DRIVER: 'meilisearch',
      SEARCHHQ_KEY: 'shq_ingest_123',
    })
    expect(cfg.enabled).toBe(true)
    expect(cfg.baseUrl).toBe('https://pool.searchhq.org')
  })

  it('disables when SEARCH_ENGINE_DRIVER is null', () => {
    const cfg = resolveSearchhqConfig({
      SEARCH_ENGINE_DRIVER: 'null',
      SEARCHHQ_KEY: 'shq_ingest_123',
    })
    expect(cfg.enabled).toBe(false)
  })
})

describe('searchCollection and admin operations', () => {
  const cfg = resolveSearchhqConfig({
    SEARCHHQ_KEY: 'shq_write',
    SEARCHHQ_READ_KEY: 'shq_read',
  })

  it('posts native search payloads with read key, filter, sort, facets and typos', async () => {
    const seen: Array<{ url: string, init: RequestInit }> = []
    const fakeFetch = (async (input: any, init: any) => {
      seen.push({ url: String(input), init })
      return Response.json({
        found: 2,
        partial: false,
        hits: [{ document: { id: '7', name: 'Angels Landing' }, score: { typos: 1 } }],
        facets: [{ column: 'difficulty', values: [{ value: 'hard', count: 2 }] }],
      })
    }) as typeof fetch

    const res = await searchCollection('trails', {
      q: 'angls landng',
      limit: 10,
      offset: 0,
      filter: 'country = "US"',
      sort: '-rating',
      facets: ['difficulty'],
      typos: 1,
    }, { config: cfg, fetch: fakeFetch, log: () => {} })

    expect(seen).toHaveLength(1)
    expect(seen[0].url).toBe('https://pool.searchhq.org/v1/collections/trails/search')
    expect((seen[0].init.headers as Record<string, string>).Authorization).toBe('Bearer shq_read')
    expect(JSON.parse(String(seen[0].init.body))).toMatchObject({
      q: 'angls landng',
      limit: 10,
      offset: 0,
      filter: 'country = "US"',
      sort: '-rating',
      facets: 'difficulty',
      typos: 1,
    })
    expect(res?.found).toBe(2)
    expect(res?.hits[0].document.name).toBe('Angels Landing')
    expect(res?.facets?.difficulty).toEqual([{ value: 'hard', count: 2 }])
  })

  it('returns null gracefully on 404, 500, or network error', async () => {
    const missing = await searchCollection('trails', { q: 'zion' }, {
      config: cfg,
      fetch: (async () => new Response('not found', { status: 404 })) as typeof fetch,
      log: () => {},
    })
    expect(missing).toBeNull()

    const down = await searchCollection('trails', { q: 'zion' }, {
      config: cfg,
      fetch: (async () => {
        throw new Error('ECONNREFUSED')
      }) as typeof fetch,
      log: () => {},
    })
    expect(down).toBeNull()
  })

  it('creates collections with stemming, upserts NDJSON, pushes synonyms, and swaps aliases', async () => {
    const calls: Array<{ method: string, url: string, contentType: string, body: string }> = []
    const fakeFetch = (async (input: any, init: any) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      calls.push({
        method: String(init?.method ?? 'GET'),
        url: String(input),
        contentType: headers['Content-Type'] ?? '',
        body: String(init?.body ?? ''),
      })
      return Response.json({ ok: true, put: 1, failed: 0, refused: 0 })
    }) as typeof fetch

    await ensureCollection('trails', {}, { config: cfg, fetch: fakeFetch })
    const upserted = await upsertDocuments('trails', [{ id: '1', name: 'Half Dome' }], { config: cfg, fetch: fakeFetch })
    await pushSynonyms('trails', WILDLOOP_TRAIL_SYNONYMS.slice(0, 2), {}, { config: cfg, fetch: fakeFetch })
    await swapCollectionAlias('trails', 'trails_20261226', { config: cfg, fetch: fakeFetch })

    expect(upserted).toEqual({ put: 1, failed: 0, refused: 0 })
    expect(calls[0].method).toBe('PUT')
    expect(calls[0].url).toBe('https://pool.searchhq.org/v1/collections/trails')
    expect(JSON.parse(calls[0].body).text).toEqual({ stem: 'en' })

    expect(calls[1].method).toBe('POST')
    expect(calls[1].contentType).toBe('application/x-ndjson')
    expect(calls[1].body).toBe('{"id":"1","name":"Half Dome"}\n')

    expect(calls[2].url).toBe('https://pool.searchhq.org/synonym_sets/trails')
    expect(calls[3].method).toBe('PATCH')
    expect(calls[3].url).toBe('https://pool.searchhq.org/collections/trails')
    expect(calls[4].url).toBe('https://pool.searchhq.org/v1/aliases/trails')
  })

  it('reports health status cleanly', async () => {
    const ok = await searchhqHealth({
      config: cfg,
      fetch: (async () => Response.json({ ok: true, status: 'available' })) as typeof fetch,
    })
    expect(ok.configured).toBe(true)
    expect(ok.ok).toBe(true)
    expect(ok.baseUrl).toBe('https://pool.searchhq.org')
  })

  it('reports index syncs to SearchHQ control plane audit endpoint', async () => {
    let seenUrl = ''
    let seenBody = ''
    const ok = await reportSearchhqIndexSync({ commitSha: 'abcdef1', deploymentId: 'rel-1' }, {
      config: cfg,
      fetch: (async (input: any, init: any) => {
        seenUrl = String(input)
        seenBody = String(init?.body ?? '')
        return Response.json({ ok: true }, { status: 201 })
      }) as typeof fetch,
    })
    expect(ok).toBe(true)
    expect(seenUrl).toBe('https://searchhq.org/api/v1/indexes/sync')
    expect(JSON.parse(seenBody)).toEqual({ commitSha: 'abcdef1', deploymentId: 'rel-1' })
  })
})

describe('document, filter and sort builders', () => {
  it('builds trail filters and escapes values safely', () => {
    expect(escapeFilterValue('a"b\\c')).toBe('"a\\"b\\\\c"')
    const filter = buildTrailSearchFilter({
      country: 'us',
      state: 'ca',
      difficulty: 'hard',
      routeType: 'loop',
      minDistance: 5,
      maxDistance: 20,
      minElevation: 1000,
      minRating: 4,
      dogsAllowed: true,
      accessible: false,
      nationalTrail: true,
      box: { minLat: 37.5, maxLat: 38.0, minLng: -120.0, maxLng: -119.0 },
    })
    expect(filter).toBe(
      'country = "US" AND state = "CA" AND whole_difficulty = "hard" AND route_type = "loop" '
      + 'AND whole_distance >= 5 AND whole_distance <= 20 AND whole_elevation >= 1000 '
      + 'AND rating >= 4 AND dogs_allowed = 1 AND national_trail = 1 '
      + 'AND geo_box(coords, 37.5, -120, 38, -119)',
    )
  })

  it('maps catalog sorts to SearchHQ sort expressions', () => {
    expect(buildTrailSearchSort('distance')).toBe('whole_distance')
    expect(buildTrailSearchSort('longest')).toBe('-whole_distance')
    expect(buildTrailSearchSort('rating')).toBe('-rating,-review_count')
    expect(buildTrailSearchSort('popular')).toBe('-review_count,-rating')
    expect(buildTrailSearchSort('nearest', { lat: 37.7, lng: -119.5 })).toBe('coords@37.7:-119.5')
    expect(buildTrailSearchSort('featured')).toBeUndefined()
  })

  it('shapes trail, place, athlete, club and event documents consistently', () => {
    const trail = toTrailSearchDoc({
      id: 42,
      name: 'Mist Trail',
      location: 'Yosemite Valley, CA',
      country: 'us',
      state: 'ca',
      latitude: 37.73,
      longitude: -119.55,
      distance: 3.1,
      elevation: 1000,
      difficulty: 'moderate',
      dogs_allowed: false,
    }, { distance: 6.4, elevation: 1950, difficulty: 'hard' })
    expect(trail.id).toBe('42')
    expect(trail.coords).toEqual([37.73, -119.55])
    expect(trail.whole_distance).toBe(6.4)
    expect(trail.whole_difficulty).toBe('hard')
    expect(trail.dogs_allowed).toBe(0)

    expect(toPlaceSearchDoc({ id: 1, kind: 'place', label: 'Sedona, AZ', state: 'az', country: 'us', trail_count: 88 })).toMatchObject({
      id: '1',
      label: 'Sedona, AZ',
      state: 'AZ',
      trail_count: 88,
    })
    expect(toAthleteSearchDoc({ id: 5, name: 'Marta Keller', activity_count: 14 })).toMatchObject({ id: '5', name: 'Marta Keller', activity_count: 14 })
    expect(toClubSearchDoc({ id: 2, name: 'Dawn Patrol', is_private: true, member_count: 12 })).toMatchObject({ id: '2', is_private: 1, member_count: 12 })
    expect(toEventSearchDoc({ id: 9, name: 'Sunrise 10k', status: 'live', start_time: '2026-11-02T09:00:00.000Z' })).toMatchObject({
      id: '9',
      status: 'live',
      start_time_ts: 1793610000,
    })
  })
})
