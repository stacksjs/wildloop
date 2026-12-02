import type { GeocoderOptions, GeocoderProvider, GeocodingResult } from 'ts-maps/services'
import { describe, expect, it } from 'bun:test'
import { GEONAMES_ATTRIBUTION } from 'ts-maps/gazetteer'
import { MapsHQGeocoder } from 'ts-maps/services'
import geo from '../../config/geo'
import { AnswerCache, configuredMapsHQ, searchPlaces } from '../../app/Support/placeSearch'

const ADDRESS: GeocodingResult = {
  text: '1450 Prospect St, La Jolla, CA 92037',
  center: { lat: 32.8468, lng: -117.2737 },
  placeType: 'address',
  properties: { id: 'mhq:1', housenumber: '1450', street: 'Prospect St', city: 'La Jolla', country_code: 'us' },
}
const TOWN: GeocodingResult = { text: 'La Jolla, California, United States', center: { lat: 32.8328, lng: -117.2713 }, placeType: 'place', properties: { name: 'La Jolla' } }

function provider(name: string, answer: (query: string, opts?: GeocoderOptions) => Promise<GeocodingResult[]>) {
  const calls: Array<{ query: string, opts?: GeocoderOptions }> = []
  const p: GeocoderProvider & { calls: typeof calls, attribution?: string } = {
    name,
    calls,
    search: async (query, opts) => {
      calls.push({ query, opts })
      return answer(query, opts)
    },
    reverse: async () => [],
  }
  return p
}

const gazetteer = () => provider('gazetteer', async () => [TOWN])

function deps(mapshq: GeocoderProvider | null, extra: Partial<Parameters<typeof searchPlaces>[2]> = {}) {
  const lines: string[] = []
  return { lines, deps: { gazetteer: gazetteer(), mapshq, log: (line: string) => void lines.push(line), ...extra } }
}

describe('place search', () => {
  it('answers from MapsHQ when it has results, with its attribution, and logs the source', async () => {
    const mapshq = provider('mapshq', async () => [ADDRESS])
    mapshq.attribution = '© MapsHQ © OpenStreetMap contributors'
    const { deps: d, lines } = deps(mapshq)
    const answer = await searchPlaces('1450 prospect st la jolla', {}, d)
    expect(answer).toEqual({ available: true, results: [ADDRESS], attribution: '© MapsHQ © OpenStreetMap contributors', source: 'mapshq' })
    expect((d.gazetteer as ReturnType<typeof gazetteer>).calls).toEqual([])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^\[geo\/search\] source=mapshq results=1 ms=\d+$/)
    expect(lines[0]).not.toContain('prospect')
  })

  it('falls back to the gazetteer when MapsHQ finds nothing', async () => {
    const { deps: d, lines } = deps(provider('mapshq', async () => []))
    const answer = await searchPlaces('la jolla', {}, d)
    expect(answer).toEqual({ available: true, results: [TOWN], attribution: GEONAMES_ATTRIBUTION, source: 'gazetteer' })
    expect(lines[0]).toContain('source=gazetteer')
  })

  it('falls back to the gazetteer within the timeout when MapsHQ does not answer', async () => {
    // The real provider, against a MapsHQ that never responds.
    const hanging = ((_: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })) as unknown as typeof fetch
    const mapshq = new MapsHQGeocoder({ apiKey: 'mapshq_sk_test', baseUrl: 'https://api.mapshq.test', timeoutMs: 50, fetch: hanging })
    const { deps: d, lines } = deps(mapshq)
    const started = performance.now()
    const answer = await searchPlaces('la jolla', {}, d)
    expect(performance.now() - started).toBeLessThan(1000)
    expect(answer.source).toBe('gazetteer')
    expect(answer.results).toEqual([TOWN])
    expect(lines[0]).toContain('source=gazetteer')
  })

  it('falls back to the gazetteer when MapsHQ errors', async () => {
    const { deps: d } = deps(provider('mapshq', async () => {
      throw new Error('MapsHQ 503 unavailable')
    }))
    expect((await searchPlaces('la jolla', {}, d)).source).toBe('gazetteer')
  })

  it('passes the proximity and country bias, and a capped limit, to MapsHQ', async () => {
    const mapshq = provider('mapshq', async () => [ADDRESS])
    const { deps: d } = deps(mapshq)
    await searchPlaces('prospect', { proximity: { lat: 32.85, lng: -117.27 }, countries: ['us'], limit: 50 }, d)
    expect(mapshq.calls[0]!.opts).toMatchObject({ proximity: { lat: 32.85, lng: -117.27 }, countries: ['us'], limit: 10 })
  })

  it('reuses a MapsHQ answer for the same query and bias, briefly', async () => {
    const mapshq = provider('mapshq', async () => [ADDRESS])
    let clock = 1_000
    const cache = new AnswerCache(60_000)
    const { deps: d, lines } = deps(mapshq, { cache, now: () => clock })
    await searchPlaces('Prospect ', { countries: ['us'] }, d)
    const again = await searchPlaces('prospect', { countries: ['us'] }, d)
    expect(again.cached).toBe(true)
    expect(mapshq.calls).toHaveLength(1)
    expect(lines[1]).toContain('source=mapshq cached')
    await searchPlaces('prospect', { countries: ['ca'] }, d)
    expect(mapshq.calls).toHaveLength(2)
    clock += 61_000
    await searchPlaces('prospect', { countries: ['us'] }, d)
    expect(mapshq.calls).toHaveLength(3)
  })

  it('does not cache a fallback answer', async () => {
    const mapshq = provider('mapshq', async () => [])
    const cache = new AnswerCache(60_000)
    const { deps: d } = deps(mapshq, { cache })
    await searchPlaces('la jolla', {}, d)
    await searchPlaces('la jolla', {}, d)
    expect(mapshq.calls).toHaveLength(2)
  })

  it('without MapsHQ, answers from the gazetteer as before', async () => {
    const { deps: d, lines } = deps(null)
    expect(await searchPlaces('la jolla', {}, d)).toEqual({ available: true, results: [TOWN], attribution: GEONAMES_ATTRIBUTION, source: 'gazetteer' })
    expect(lines[0]).toContain('source=gazetteer')
  })

  it('is unavailable with no gazetteer and no MapsHQ answer', async () => {
    expect(await searchPlaces('x', {}, { gazetteer: null, mapshq: null, log: () => {} })).toEqual({ available: false, results: [], source: null })
    const failing = provider('mapshq', async () => {
      throw new Error('down')
    })
    expect((await searchPlaces('x', {}, { gazetteer: null, mapshq: failing, log: () => {} })).available).toBe(false)
  })
})

describe('configuration', () => {
  it('defaults to the gazetteer', () => {
    expect(geo.search.source).toBe(process.env.GEO_SEARCH_SOURCE === 'mapshq' ? 'mapshq' : 'gazetteer')
    expect(configuredMapsHQ({ ...geo, search: { source: 'gazetteer' }, mapshq: { ...geo.mapshq, key: 'mapshq_sk_x' } })).toBeNull()
  })

  it('needs both the switch and a key to use MapsHQ', () => {
    expect(configuredMapsHQ({ ...geo, search: { source: 'mapshq' }, mapshq: { ...geo.mapshq, key: '' } })).toBeNull()
    const made = configuredMapsHQ({ ...geo, search: { source: 'mapshq' }, mapshq: { ...geo.mapshq, url: 'https://staging.mapshq.test', key: 'mapshq_sk_x' } })
    expect(made).toBeInstanceOf(MapsHQGeocoder)
    expect(made!.baseUrl).toBe('https://staging.mapshq.test')
  })

  it('leaves reverse geocoding on the gazetteer', async () => {
    const source = await Bun.file(new URL('../../app/Actions/Geo/GeoReverseAction.ts', import.meta.url)).text()
    expect(source).toContain('gazetteer.reverseSync')
    expect(source).not.toContain('MapsHQ')
  })
})
