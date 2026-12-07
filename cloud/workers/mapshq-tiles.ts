/**
 * What the tiles Worker does differently on tiles.mapshq.org: MapsHQ's key
 * check, its usage records and its TileJSON branding. tiles.wildloop.org is
 * never touched by any of it: every hook here returns at once for any other
 * host, so that hostname is served exactly as before.
 *
 * - Keys (stacksjs/mapshq M159). A publishable key (`mapshq_pk_…`) in the
 *   `X-MapsHQ-Key` header, or as `?key=` for tile and TileJSON URLs; a secret
 *   key in a URL is refused, as everywhere in MapsHQ (ADR 0004). The key is
 *   looked up by its SHA-256 in the key-status store MapsHQ publishes to
 *   (`MAPSHQ_KEYS`, a KV namespace of `{ active, origins, expires? }` by
 *   hash, written by MapsHQ's app/Tiles/keyStatus.ts), with a minute's memory
 *   per isolate, so a revocation reaches the edge within the store's own
 *   propagation plus a minute. MapsHQ publishes only keys that may load tiles
 *   (publishable, `tiles` scope, standing, team not suspended); any other is
 *   absent. A key past `expires` is refused at once, whatever was
 *   remembered. A browser request from an origin the key does not list is
 *   refused, with MapsHQ's own rule: an exact origin, or `https://*.example.com`
 *   for its subdomains. Refusals are MapsHQ's problem+json errors, never
 *   cached. Without the store bound, every request on this host is refused as
 *   `unavailable`: no key can be checked, so none passes.
 * - Usage (M160). One data point per tile, TileJSON or object served to a
 *   key, into the `MAPSHQ_TILE_USAGE` Analytics Engine dataset, after the
 *   response and never in its way. Unbound, nothing is counted: tiles are not
 *   metered at launch (MapsHQ ADR 0005).
 * - Branding (M161). This host's TileJSON is named MapsHQ and carries
 *   MapsHQ's attribution with the data credits the licences require, in
 *   place of the Wildloop line the build publishes.
 *
 * Both stores are bound under `infrastructure.workers.tiles.bindings` in
 * config/cloud.ts.
 */
import type { AuthorizeResult, TileJSONHostFields, TileServedEvent, TileWorkerEnv } from 'ts-maps/worker'

export const MAPSHQ_TILES_HOST = 'tiles.mapshq.org'
export const MAPSHQ_KEY_HEADER = 'X-MapsHQ-Key'

/** The TileJSON fields tiles.mapshq.org presents, data credits included. */
export const MAPSHQ_TILEJSON: TileJSONHostFields = {
  name: 'MapsHQ',
  description: 'The MapsHQ planet basemap, in the OpenMapTiles schema',
  attribution: '<a href="https://mapshq.org">&copy; MapsHQ</a> &copy; <a href="https://openmaptiles.org/">OpenMapTiles</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
}

/** The parts of a Workers KV namespace the key check reads. */
export interface KeyStore {
  get: (key: string, type: 'json') => Promise<unknown>
}

/** The parts of an Analytics Engine dataset the usage hook writes. */
export interface UsageSink {
  writeDataPoint: (point: { indexes?: string[], blobs?: string[], doubles?: number[] }) => void
}

export interface MapsHQTilesEnv {
  MAPSHQ_KEYS?: KeyStore
  MAPSHQ_TILE_USAGE?: UsageSink
}

/** A key as the store publishes it, by the SHA-256 of the key. */
export interface KeyStatus {
  active: boolean
  /** Origins a browser may use the key from (exact, or `scheme://*.domain`); empty or absent for any. */
  origins?: string[]
  /** When the key stops working, in Unix milliseconds; absent for no expiry. */
  expires?: number
}

/** What the key check hands the usage hook. */
export interface KeyContext {
  keyHash: string
}

const MEMORY_MS = 60_000
const NEGATIVE_MEMORY_MS = 5_000
const MAX_VALID_KEYS = 2_048
const MAX_NEGATIVE_KEYS = 256

const validMemory = new Map<string, { status: KeyStatus, until: number }>()
const negativeMemory = new Map<string, number>()
const inFlightKeys = new Map<string, Promise<KeyStatus | null>>()
const keyHashCache = new Map<string, string>()

const TEXT_ENCODER = new TextEncoder()
const HEX: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
const MAPSHQ_HTTPS_PREFIX = `https://${MAPSHQ_TILES_HOST}/`
const MAPSHQ_HTTP_PREFIX = `http://${MAPSHQ_TILES_HOST}/`

/** Forget remembered key statuses (tests). */
export function forgetKeys(): void {
  validMemory.clear()
  negativeMemory.clear()
  inFlightKeys.clear()
  keyHashCache.clear()
}

/** Extract `?key=` without allocating `new URL()` on every tile request. */
function queryKey(url: string): string | null {
  const q = url.indexOf('?')
  if (q === -1)
    return null
  let pos = q + 1
  const end = url.indexOf('#', pos)
  const limit = end === -1 ? url.length : end
  while (pos < limit) {
    let amp = url.indexOf('&', pos)
    if (amp === -1 || amp > limit)
      amp = limit
    if (url.startsWith('key=', pos)) {
      const raw = url.slice(pos + 4, amp)
      if (!raw.includes('%') && !raw.includes('+'))
        return raw
      try {
        return decodeURIComponent(raw.replace(/\+/g, ' '))
      }
      catch {
        return raw
      }
    }
    pos = amp + 1
  }
  return null
}

async function cachedKeyHash(key: string): Promise<string> {
  const cached = keyHashCache.get(key)
  if (cached !== undefined) {
    keyHashCache.delete(key)
    keyHashCache.set(key, cached)
    return cached
  }
  const hash = await sha256Hex(key)
  setBounded(keyHashCache, key, hash, MAX_VALID_KEYS)
  return hash
}

export function isMapsHQHost(request: Request): boolean {
  const url = request.url
  if (url.startsWith(MAPSHQ_HTTPS_PREFIX) || url.startsWith(MAPSHQ_HTTP_PREFIX))
    return true
  // Fast reject for the common non-MapsHQ host (`https://tiles.wildloop.org/...`)
  // without allocating a URL parser unless the hostname could possibly match.
  if (!url.includes(MAPSHQ_TILES_HOST))
    return false
  return new URL(url).hostname.toLowerCase() === MAPSHQ_TILES_HOST
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', TEXT_ENCODER.encode(text)))
  let hex = ''
  for (let i = 0; i < digest.length; i++)
    hex += HEX[digest[i]!]!
  return hex
}

const TITLES: Record<string, string> = {
  missing_key: 'A MapsHQ key is required',
  invalid_key: 'The MapsHQ key is not valid',
  secret_key_in_url: 'Secret keys may not be sent in a URL',
  scope_not_allowed: 'This key may not load tiles',
  origin_not_allowed: 'The key is not allowed from this origin',
  unavailable: 'Tile access is unavailable',
}

/** A MapsHQ problem+json error (ADR 0004), never cached. */
export function problem(status: number, code: string, detail?: string): Response {
  const body = { type: `https://mapshq.org/errors/${code}`, title: TITLES[code] ?? code, status, code, ...(detail ? { detail } : {}), request_id: `req_${crypto.randomUUID()}` }
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/problem+json', 'Cache-Control': 'no-store' },
  })
}

function setBounded<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  if (map.has(key))
    map.delete(key)
  else if (map.size >= limit)
    map.delete(map.keys().next().value!)
  map.set(key, value)
}

async function keyStatus(store: KeyStore, keyHash: string, now: number): Promise<KeyStatus | null> {
  const known = validMemory.get(keyHash)
  if (known) {
    if (known.until > now) {
      validMemory.delete(keyHash)
      validMemory.set(keyHash, known)
      return known.status
    }
    validMemory.delete(keyHash)
  }

  const negUntil = negativeMemory.get(keyHash)
  if (negUntil !== undefined) {
    if (negUntil > now)
      return null
    negativeMemory.delete(keyHash)
  }

  // Coalesce concurrent cold lookups for the same key (e.g. 20-40 tiles firing
  // in parallel when a map opens) into a single KV read.
  let pending = inFlightKeys.get(keyHash)
  if (!pending) {
    pending = (async () => {
      const found = await store.get(keyHash, 'json') as KeyStatus | null
      const status = found && typeof found.active === 'boolean' ? found : null
      if (status)
        setBounded(validMemory, keyHash, { status, until: now + MEMORY_MS }, MAX_VALID_KEYS)
      else
        setBounded(negativeMemory, keyHash, now + NEGATIVE_MEMORY_MS, MAX_NEGATIVE_KEYS)
      return status
    })().finally(() => {
      if (inFlightKeys.get(keyHash) === pending)
        inFlightKeys.delete(keyHash)
    })
    inFlightKeys.set(keyHash, pending)
  }
  return pending
}

/** The request's origin as a browser states it, from `Origin` or else `Referer`. */
function requestOrigin(request: Request): string | null {
  const origin = request.headers.get('Origin')
  if (origin && origin !== 'null')
    return origin
  const referer = request.headers.get('Referer')
  try {
    return referer ? new URL(referer).origin : null
  }
  catch {
    return null
  }
}

/**
 * MapsHQ's origin rule (`originAllowed` in @stacksjs/auth, which the API
 * applies to the same keys): an exact origin, `scheme://*.domain` for any
 * subdomain of `domain` on that scheme, or `*` for any. Case and trailing
 * slashes in the rule do not matter.
 */
export function originAllowed(origin: string, allowed: readonly string[]): boolean {
  let parsed: URL
  try {
    parsed = new URL(origin)
  }
  catch {
    return false
  }
  return allowed.some((entry) => {
    const rule = entry.trim().toLowerCase().replace(/\/+$/, '')
    if (rule === '*')
      return true
    const wildcard = /^(https?):\/\/\*\.(.+)$/.exec(rule)
    if (wildcard)
      return parsed.protocol === `${wildcard[1]}:` && parsed.host.endsWith(`.${wildcard[2]}`)
    return parsed.origin === rule
  })
}

/** The key check: the tile Worker's `authorize`. Nothing for any host but MapsHQ's. */
export async function authorizeMapsHQ(request: Request, env: TileWorkerEnv, now: number = Date.now()): Promise<AuthorizeResult> {
  if (!isMapsHQHost(request))
    return undefined
  const headerKey = request.headers.get(MAPSHQ_KEY_HEADER)
  const fromUrl = headerKey === null ? queryKey(request.url) : null
  const key = headerKey ?? fromUrl
  if (!key)
    return problem(401, 'missing_key', `Send a publishable key in the ${MAPSHQ_KEY_HEADER} header or as ?key=`)
  if (key.startsWith('mapshq_sk_'))
    return fromUrl === key ? problem(403, 'secret_key_in_url', 'Use a publishable key (mapshq_pk_…) in tile URLs') : problem(403, 'scope_not_allowed', 'Tiles take a publishable key (mapshq_pk_…)')
  if (!key.startsWith('mapshq_pk_'))
    return problem(401, 'invalid_key')
  const store = (env as MapsHQTilesEnv).MAPSHQ_KEYS
  if (!store)
    return problem(503, 'unavailable', 'Keys cannot be checked on this host yet')
  const keyHash = await cachedKeyHash(key)
  const status = await keyStatus(store, keyHash, now)
  if (!status?.active || (typeof status.expires === 'number' && status.expires <= now))
    return problem(401, 'invalid_key')
  const origin = requestOrigin(request)
  if (origin && status.origins?.length && !originAllowed(origin, status.origins))
    return problem(403, 'origin_not_allowed', `${origin} is not among this key's origins`)
  return { context: { keyHash } satisfies KeyContext }
}

/** The usage hook: the tile Worker's `onServed`. Only what was served to a MapsHQ key. */
export function recordMapsHQUsage(event: TileServedEvent, env: TileWorkerEnv): void {
  const context = event.context as KeyContext | undefined
  const sink = (env as MapsHQTilesEnv).MAPSHQ_TILE_USAGE
  if (event.host.toLowerCase() !== MAPSHQ_TILES_HOST || !context?.keyHash || !sink)
    return
  sink.writeDataPoint({
    indexes: [context.keyHash],
    blobs: [event.kind, event.cacheTier, String(event.status), event.archive],
    doubles: [1, event.bytes],
  })
}
