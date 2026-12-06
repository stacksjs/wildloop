import type { GeocoderOptions, GeocoderProvider, GeocodingResult, LatLngLike } from 'ts-maps/services'
import { log } from '@stacksjs/logging'
import { GEONAMES_ATTRIBUTION } from 'ts-maps/gazetteer'
import { GeocoderChain, MapsHQGeocoder } from 'ts-maps/services'
import geo from '../../config/geo'
import { openGazetteer } from './gazetteer'

/**
 * Place search for `/api/geo/search`, from the gazetteer or, when
 * config/geo.ts says so, from MapsHQ with the gazetteer behind it.
 *
 * With MapsHQ, a ts-maps `GeocoderChain` asks MapsHQ first and the gazetteer
 * when MapsHQ fails (a timeout of `timeoutMs`, an error, a rate limit, which
 * the chain then skips for its `Retry-After`) or finds nothing. A MapsHQ
 * answer is reused for `cacheMs` for the same query and bias, so a prefix
 * typed twice is asked once. Every answer is logged with the source that gave
 * it, never with what was typed, so the fallback rate shows in the logs.
 */

export type PlaceSource = 'mapshq' | 'gazetteer'

export interface PlaceSearchAnswer {
  /** False when nothing could answer: no gazetteer built and no MapsHQ answer. */
  available: boolean
  results: GeocodingResult[]
  attribution?: string
  /** Who answered, or null when nobody could. */
  source: PlaceSource | null
  cached?: boolean
}

export interface PlaceSearchDeps {
  /** The gazetteer, or null before `buddy geo:import`. */
  gazetteer: GeocoderProvider | null
  /** MapsHQ, or null when search is not configured to use it. */
  mapshq: (GeocoderProvider & { attribution?: string }) | null
  cache?: AnswerCache
  now?: () => number
  log?: (line: string) => void
}

/** Recent MapsHQ answers by query and bias, least-recently-used dropped first. */
export class AnswerCache {
  private entries = new Map<string, { answer: PlaceSearchAnswer, until: number }>()
  /** In-flight singleflight requests keyed by cache key so concurrent identical queries coalesce. */
  readonly inFlight = new Map<string, Promise<PlaceSearchAnswer>>()
  constructor(readonly ttlMs: number, readonly maxEntries = 500) {}

  get(key: string, now: number): PlaceSearchAnswer | undefined {
    const hit = this.entries.get(key)
    if (!hit)
      return undefined
    if (hit.until <= now) {
      this.entries.delete(key)
      return undefined
    }
    // Refresh recency for true O(1) LRU eviction.
    this.entries.delete(key)
    this.entries.set(key, hit)
    return hit.answer
  }

  set(key: string, answer: PlaceSearchAnswer, now: number): void {
    this.entries.delete(key)
    this.entries.set(key, { answer, until: now + this.ttlMs })
    while (this.entries.size > this.maxEntries)
      this.entries.delete(this.entries.keys().next().value!)
  }
}

const round2 = (n: number): number => Math.round(n * 100) / 100

function cacheKey(query: string, options: GeocoderOptions): string {
  // The signal is not part of the question. Quantize proximity/bbox to 0.01°
  // (~1.1 km) and normalize countries so nearby callers share cached answers.
  // eslint-disable-next-line pickier/no-unused-vars
  const { signal, proximity, bbox, countries, ...rest } = options
  const normalized: Record<string, unknown> = { ...rest }
  if (proximity) {
    const p = Array.isArray(proximity)
      ? [round2(proximity[0]), round2(proximity[1])]
      : { lat: round2((proximity as { lat: number }).lat), lng: round2((proximity as { lng: number }).lng) }
    normalized.proximity = p
  }
  if (bbox && Array.isArray(bbox))
    normalized.bbox = bbox.map(round2)
  if (countries?.length)
    normalized.countries = [...countries].map(c => c.toLowerCase()).sort()
  return JSON.stringify([query.trim().toLowerCase(), normalized])
}

/**
 * Persistent `GeocoderChain` per `(mapshq, gazetteer)` pair so 429 cooldown
 * state survives across requests instead of resetting on every search.
 */
interface PersistentChain {
  gazetteer: GeocoderProvider | null
  chain: GeocoderChain
  lastSource: PlaceSource | null
}

const persistentChains = new WeakMap<GeocoderProvider, PersistentChain>()

function getChain(mapshq: GeocoderProvider, gazetteer: GeocoderProvider | null): PersistentChain {
  const cached = persistentChains.get(mapshq)
  if (cached && cached.gazetteer === gazetteer)
    return cached
  const entry: PersistentChain = { gazetteer, chain: null as unknown as GeocoderChain, lastSource: null }
  const wrap = (provider: GeocoderProvider, source: PlaceSource): GeocoderProvider => ({
    name: provider.name,
    async search(query: string, opts?: GeocoderOptions) {
      const results = await provider.search(query, opts)
      entry.lastSource = source
      return results
    },
    reverse: (center: LatLngLike, opts?: GeocoderOptions) => provider.reverse(center, opts),
  })
  const members = [wrap(mapshq, 'mapshq')]
  if (gazetteer)
    members.push(wrap(gazetteer, 'gazetteer'))
  entry.chain = new GeocoderChain(members, { fallThroughOnEmpty: true })
  persistentChains.set(mapshq, entry)
  return entry
}

export async function searchPlaces(query: string, options: GeocoderOptions, deps: PlaceSearchDeps): Promise<PlaceSearchAnswer> {
  const now = deps.now ?? Date.now
  const write = deps.log ?? (line => log.info(line))
  const started = now()
  const opts: GeocoderOptions = { ...options, limit: Math.min(options.limit ?? 6, 10) }

  let answer: PlaceSearchAnswer
  if (!deps.mapshq) {
    answer = deps.gazetteer
      ? { available: true, results: await deps.gazetteer.search(query, opts), attribution: GEONAMES_ATTRIBUTION, source: 'gazetteer' }
      : { available: false, results: [], source: null }
  }
  else {
    const key = cacheKey(query, opts)
    const hit = deps.cache?.get(key, now())
    if (hit) {
      answer = { ...hit, cached: true }
    }
    else {
      const run = async (): Promise<PlaceSearchAnswer> => {
        const persistent = getChain(deps.mapshq!, deps.gazetteer)
        persistent.lastSource = null
        try {
          const results = await persistent.chain.search(query, opts)
          const source = persistent.lastSource
          const resolved: PlaceSearchAnswer = {
            available: true,
            results,
            attribution: source === 'mapshq' ? deps.mapshq!.attribution : GEONAMES_ATTRIBUTION,
            source,
          }
          if (source === 'mapshq' && results.length)
            deps.cache?.set(key, resolved, now())
          return resolved
        }
        catch {
          // MapsHQ failed and there is no gazetteer to fall back on.
          return { available: false, results: [], source: null }
        }
      }

      if (deps.cache && !opts.signal) {
        let pending = deps.cache.inFlight.get(key)
        if (!pending) {
          pending = run().finally(() => {
            if (deps.cache!.inFlight.get(key) === pending)
              deps.cache!.inFlight.delete(key)
          })
          deps.cache.inFlight.set(key, pending)
        }
        answer = await pending
      }
      else {
        answer = await run()
      }
    }
  }

  write(`[geo/search] source=${answer.source ?? 'none'}${answer.cached ? ' cached' : ''} results=${answer.results.length} ms=${Math.round(now() - started)}`)
  return answer
}

let mapshq: { key: string, url: string, timeoutMs: number, geocoder: MapsHQGeocoder } | null = null
let cache: AnswerCache | null = null

/** MapsHQ as config/geo.ts sets it up, or null when search stays on the gazetteer. */
export function configuredMapsHQ(config: typeof geo = geo): MapsHQGeocoder | null {
  const { key, url, timeoutMs } = config.mapshq
  if (config.search.source !== 'mapshq' || !key)
    return null
  if (!mapshq || mapshq.key !== key || mapshq.url !== url || mapshq.timeoutMs !== timeoutMs)
    mapshq = { key, url, timeoutMs, geocoder: new MapsHQGeocoder({ apiKey: key, baseUrl: url, timeoutMs }) }
  return mapshq.geocoder
}

/** `/api/geo/search` as configured. */
export function searchPlacesConfigured(query: string, options: GeocoderOptions): Promise<PlaceSearchAnswer> {
  cache ??= new AnswerCache(geo.mapshq.cacheMs)
  return searchPlaces(query, options, { gazetteer: openGazetteer(), mapshq: configuredMapsHQ(), cache })
}
