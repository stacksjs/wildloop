/**
 * SearchHQ (`zig-search`) client, schemas, synonyms, caching and circuit breaker
 * for Wildloop.
 *
 * Every search surface in Wildloop — unified `/api/search`, autocomplete
 * `/api/search/suggest`, trail catalog `/api/trails?q=`, athlete search
 * `/api/users/search?q=`, club search `/api/clubs?q=` and event search
 * `/api/events?q=` — asks SearchHQ first when configured, and falls back
 * transparently to SQLite/FTS5 when SearchHQ is unconfigured, warming up, or
 * temporarily unreachable.
 *
 * Talks directly to the SearchHQ engine (`https://pool.searchhq.org` or a
 * dedicated / local `zig-search` cluster) using the native v1 API (`PUT
 * /v1/collections/{name}`, NDJSON `POST /v1/collections/{name}/documents`,
 * `POST /v1/collections/{name}/search`, `PUT /v1/aliases/{alias}`) and the
 * Typesense-compatible synonym endpoints (`/synonym_sets/{set}`, `PATCH
 * /collections/{name}`).
 */

import { log } from '@stacksjs/logging'

export type SearchhqCollectionKey = 'trails' | 'search_places' | 'athletes' | 'clubs' | 'events'

export interface SearchhqColumnDef {
  name: string
  type: 'int' | 'float' | 'keyword' | 'geo'
}

export interface SearchhqCollectionSchema {
  id: string
  fields: string[]
  columns: SearchhqColumnDef[]
  stem?: string
}

export interface SearchhqSynonymItem {
  id: string
  synonyms: string[]
}

export interface SearchhqRuntimeConfig {
  enabled: boolean
  baseUrl: string
  controlUrl: string
  readKey: string
  writeKey: string
  namespace: string
  indexPrefix: string
  timeoutMs: number
  syncTimeoutMs: number
}

export interface SearchhqQuery {
  q: string
  limit?: number
  offset?: number
  filter?: string
  sort?: string
  facets?: string[]
  typos?: number
  timeoutMs?: number
}

export interface SearchhqHit<T extends Record<string, unknown> = Record<string, unknown>> {
  document: T
  score?: Record<string, number>
  curated?: boolean
}

export interface SearchhqFacetValue {
  value: string | number
  count: number
}

export interface SearchhqSearchResult<T extends Record<string, unknown> = Record<string, unknown>> {
  found: number
  partial: boolean
  hits: Array<SearchhqHit<T>>
  facets?: Record<string, SearchhqFacetValue[]>
  tookMs: number
}

export interface SearchhqHealthStatus {
  configured: boolean
  ok: boolean
  baseUrl?: string
  latencyMs?: number
  detail?: string
}

export interface SearchhqDeps {
  fetch?: typeof fetch
  config?: SearchhqRuntimeConfig
  now?: () => number
  log?: (line: string) => void
}

/** Collection schemas for all five Wildloop search domains. */
export const SEARCHHQ_COLLECTIONS: Record<SearchhqCollectionKey, SearchhqCollectionSchema> = {
  trails: {
    id: 'id',
    stem: 'en',
    fields: ['name', 'location', 'state_name', 'managed_by', 'tags', 'allowed_uses', 'description'],
    columns: [
      { name: 'country', type: 'keyword' },
      { name: 'state', type: 'keyword' },
      { name: 'difficulty', type: 'keyword' },
      { name: 'route_type', type: 'keyword' },
      { name: 'source', type: 'keyword' },
      { name: 'distance', type: 'float' },
      { name: 'elevation', type: 'float' },
      { name: 'rating', type: 'float' },
      { name: 'review_count', type: 'int' },
      { name: 'browse_band', type: 'int' },
      { name: 'dogs_allowed', type: 'int' },
      { name: 'wheelchair_accessible', type: 'int' },
      { name: 'national_trail', type: 'int' },
      { name: 'coords', type: 'geo' },
      { name: 'whole_distance', type: 'float' },
      { name: 'whole_elevation', type: 'float' },
      { name: 'whole_difficulty', type: 'keyword' },
    ],
  },
  search_places: {
    id: 'id',
    fields: ['label', 'state_name', 'state', 'country'],
    columns: [
      { name: 'kind', type: 'keyword' },
      { name: 'state', type: 'keyword' },
      { name: 'country', type: 'keyword' },
      { name: 'trail_count', type: 'int' },
    ],
  },
  athletes: {
    id: 'id',
    fields: ['name', 'location', 'bio'],
    columns: [
      { name: 'activity_count', type: 'int' },
      { name: 'follower_count', type: 'int' },
      { name: 'territories_owned', type: 'int' },
      { name: 'total_area_owned', type: 'float' },
    ],
  },
  clubs: {
    id: 'id',
    stem: 'en',
    fields: ['name', 'location', 'description'],
    columns: [
      { name: 'club_type', type: 'keyword' },
      { name: 'is_private', type: 'int' },
      { name: 'member_count', type: 'int' },
      { name: 'creator_id', type: 'int' },
    ],
  },
  events: {
    id: 'id',
    stem: 'en',
    fields: ['name', 'location', 'description'],
    columns: [
      { name: 'event_type', type: 'keyword' },
      { name: 'status', type: 'keyword' },
      { name: 'visibility', type: 'keyword' },
      { name: 'club_id', type: 'int' },
      { name: 'host_id', type: 'int' },
      { name: 'start_time_ts', type: 'int' },
    ],
  },
}

/** Outdoor and trail abbreviations/synonyms pushed to SearchHQ on sync. */
export const WILDLOOP_TRAIL_SYNONYMS: SearchhqSynonymItem[] = [
  { id: 'mountain', synonyms: ['mt', 'mount', 'mtn', 'mountain'] },
  { id: 'peak', synonyms: ['pk', 'peak', 'summit'] },
  { id: 'lake', synonyms: ['lk', 'lake', 'pond'] },
  { id: 'creek', synonyms: ['crk', 'creek', 'brook', 'stream'] },
  { id: 'trail', synonyms: ['tr', 'trl', 'trail', 'path'] },
  { id: 'ridge', synonyms: ['rdg', 'ridge', 'crest'] },
  { id: 'canyon', synonyms: ['cyn', 'canyon', 'gorge'] },
  { id: 'waterfall', synonyms: ['falls', 'waterfall', 'cascade'] },
  { id: 'loop', synonyms: ['loop', 'circuit', 'ring'] },
  { id: 'dog', synonyms: ['dog', 'dogs', 'pup', 'pet', 'dog-friendly'] },
  { id: 'mtb', synonyms: ['mtb', 'mountain bike', 'biking', 'cycling'] },
  { id: 'running', synonyms: ['run', 'running', 'trail run', 'jog', 'ultra'] },
  { id: 'hiking', synonyms: ['hike', 'hiking', 'trek', 'walk'] },
]

export const WILDLOOP_EVENT_SYNONYMS: SearchhqSynonymItem[] = [
  { id: 'backyard', synonyms: ['backyard', 'backyard ultra', 'last one standing'] },
  { id: 'group-run', synonyms: ['group run', 'social run', 'run club'] },
  { id: 'race', synonyms: ['race', 'marathon', 'half marathon', 'ultra', '5k', '10k'] },
]

/** Resolve SearchHQ connection settings from the environment. */
export function resolveSearchhqConfig(env: Record<string, string | undefined> = typeof Bun !== 'undefined' ? Bun.env : process.env): SearchhqRuntimeConfig {
  const driver = (env.SEARCH_ENGINE_DRIVER || 'zig-search').trim().toLowerCase()
  const writeKey = (env.ZIG_SEARCH_API_KEY || env.SEARCHHQ_KEY || '').trim()
  const readKey = (env.SEARCHHQ_READ_KEY || writeKey).trim()
  const explicitUrl = (env.ZIG_SEARCH_URL || '').trim()
  const poolUrl = (env.SEARCHHQ_POOL_URL || 'https://pool.searchhq.org').trim()
  const controlUrl = (env.SEARCHHQ_URL || 'https://searchhq.org').trim().replace(/\/+$/, '')
  const explicitHost = (env.ZIG_SEARCH_HOST || '').trim()

  let baseUrl = ''
  if (explicitUrl) {
    baseUrl = explicitUrl.replace(/\/+$/, '')
  }
  else if (explicitHost) {
    const protocol = env.ZIG_SEARCH_PROTOCOL === 'https' ? 'https' : 'http'
    const defaultPort = protocol === 'https' ? 443 : 80
    const port = env.ZIG_SEARCH_PORT ? Number(env.ZIG_SEARCH_PORT) : (protocol === 'https' ? 443 : 8108)
    baseUrl = port === defaultPort ? `${protocol}://${explicitHost}` : `${protocol}://${explicitHost}:${port}`
  }
  else if (readKey || writeKey) {
    baseUrl = poolUrl.replace(/\/+$/, '')
  }

  const namespace = (env.ZIG_SEARCH_NAMESPACE || '').trim()
  const indexPrefix = (env.SEARCHHQ_INDEX_PREFIX || '').trim()
  const timeoutRaw = Number(env.SEARCHHQ_TIMEOUT_MS)
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw >= 100 ? timeoutRaw : 800

  const hasSearchhqKeys = Boolean(env.SEARCHHQ_KEY?.trim() || env.SEARCHHQ_READ_KEY?.trim())
  const enabled = driver !== 'null'
    && (driver === 'zig-search' || hasSearchhqKeys)
    && Boolean(baseUrl)
    && (Boolean(readKey || writeKey) || Boolean(explicitUrl || explicitHost))

  return {
    enabled,
    baseUrl,
    controlUrl,
    readKey,
    writeKey,
    namespace,
    indexPrefix,
    timeoutMs,
    syncTimeoutMs: 30_000,
  }
}

export function collectionName(key: SearchhqCollectionKey, cfg: Pick<SearchhqRuntimeConfig, 'indexPrefix'> = resolveSearchhqConfig()): string {
  return cfg.indexPrefix ? `${cfg.indexPrefix}${key}` : key
}

export function isSearchhqConfigured(cfg: SearchhqRuntimeConfig = resolveSearchhqConfig()): boolean {
  return cfg.enabled
}

/** Escape a string value for a zig-search native filter expression. */
export function escapeFilterValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

// ── Circuit breaker & read cache ─────────────────────────────────────────────

const FAILURE_THRESHOLD = 3
const COOLDOWN_MS = 30_000

interface CircuitState {
  failures: number
  openUntil: number
}

const circuit: CircuitState = { failures: 0, openUntil: 0 }

export function resetSearchhqState(): void {
  circuit.failures = 0
  circuit.openUntil = 0
  readCache.clear()
}

function isCircuitOpen(now: number): boolean {
  return circuit.openUntil > now
}

function recordSuccess(): void {
  circuit.failures = 0
  circuit.openUntil = 0
}

function recordFailure(now: number): void {
  circuit.failures++
  if (circuit.failures >= FAILURE_THRESHOLD) {
    circuit.openUntil = now + COOLDOWN_MS
    circuit.failures = 0
  }
}

class SearchReadCache {
  private entries = new Map<string, { value: SearchhqSearchResult<any>, until: number }>()
  readonly inFlight = new Map<string, Promise<SearchhqSearchResult<any> | null>>()
  constructor(private readonly ttlMs = 30_000, private readonly maxEntries = 500) {}

  get<T extends Record<string, unknown>>(key: string, now: number): SearchhqSearchResult<T> | undefined {
    const entry = this.entries.get(key)
    if (!entry)
      return undefined
    if (entry.until <= now) {
      this.entries.delete(key)
      return undefined
    }
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value as SearchhqSearchResult<T>
  }

  set(key: string, value: SearchhqSearchResult<any>, now: number): void {
    this.entries.delete(key)
    this.entries.set(key, { value, until: now + this.ttlMs })
    while (this.entries.size > this.maxEntries)
      this.entries.delete(this.entries.keys().next().value!)
  }

  clear(): void {
    this.entries.clear()
    this.inFlight.clear()
  }
}

const readCache = new SearchReadCache()

function authHeaders(cfg: SearchhqRuntimeConfig, mode: 'read' | 'write', contentType = 'application/json'): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': contentType }
  const key = mode === 'read' ? (cfg.readKey || cfg.writeKey) : cfg.writeKey
  if (key)
    headers.Authorization = `Bearer ${key}`
  if (cfg.namespace)
    headers['X-Namespace'] = cfg.namespace
  return headers
}

// ── Query execution ──────────────────────────────────────────────────────────

/**
 * Search a SearchHQ collection. Returns `null` when SearchHQ is unconfigured,
 * in cooldown, missing the collection (404), timed out, or errored — allowing
 * every caller to fall back cleanly to SQLite/FTS5.
 */
export async function searchCollection<T extends Record<string, unknown> = Record<string, unknown>>(
  key: SearchhqCollectionKey,
  query: SearchhqQuery,
  deps: SearchhqDeps = {},
): Promise<SearchhqSearchResult<T> | null> {
  const cfg = deps.config ?? resolveSearchhqConfig()
  if (!cfg.enabled)
    return null

  const now = deps.now ?? Date.now
  if (!deps.fetch && isCircuitOpen(now()))
    return null

  const name = collectionName(key, cfg)
  const payload: Record<string, unknown> = {
    q: query.q,
    limit: query.limit ?? 20,
    offset: query.offset ?? 0,
    count: true,
    timeout_ms: Math.max(100, Math.min(query.timeoutMs ?? cfg.timeoutMs, 5000)),
  }
  if (query.filter)
    payload.filter = query.filter
  if (query.sort)
    payload.sort = query.sort
  if (query.facets?.length)
    payload.facets = query.facets.join(',')
  if (typeof query.typos === 'number')
    payload.typos = query.typos

  const cacheKey = !deps.fetch ? `${cfg.baseUrl}|${name}|${JSON.stringify(payload)}` : null
  if (cacheKey) {
    const cached = readCache.get<T>(cacheKey, now())
    if (cached)
      return cached
    const inflight = readCache.inFlight.get(cacheKey)
    if (inflight)
      return inflight as Promise<SearchhqSearchResult<T> | null>
  }

  const run = async (): Promise<SearchhqSearchResult<T> | null> => {
    const started = now()
    const doFetch = deps.fetch ?? fetch
    const writeLog = deps.log ?? (line => log.info(line))
    try {
      const res = await doFetch(`${cfg.baseUrl}/v1/collections/${encodeURIComponent(name)}/search`, {
        method: 'POST',
        headers: authHeaders(cfg, 'read'),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(query.timeoutMs ?? cfg.timeoutMs),
      })
      if (!res.ok) {
        if (res.status >= 500 && !deps.fetch)
          recordFailure(now())
        writeLog(`[searchhq] search ${name} failed status=${res.status}`)
        return null
      }
      const raw = await res.json() as {
        found?: number
        partial?: boolean
        hits?: Array<{ document: T, score?: Record<string, number>, curated?: boolean }>
        facets?: Array<{ column: string, values: Array<{ value: string | number, count: number }> }>
      }
      if (!deps.fetch)
        recordSuccess()

      const facets = Array.isArray(raw.facets) && raw.facets.length > 0
        ? Object.fromEntries(raw.facets.map(f => [f.column, f.values ?? []]))
        : undefined
      const result: SearchhqSearchResult<T> = {
        found: Number(raw.found ?? 0),
        partial: Boolean(raw.partial),
        hits: Array.isArray(raw.hits) ? raw.hits : [],
        ...(facets ? { facets } : {}),
        tookMs: Math.max(0, Math.round(now() - started)),
      }
      if (cacheKey)
        readCache.set(cacheKey, result, now())
      return result
    }
    catch (error) {
      if (!deps.fetch)
        recordFailure(now())
      writeLog(`[searchhq] search ${name} error=${error instanceof Error ? error.name : 'unknown'}`)
      return null
    }
  }

  if (!cacheKey)
    return run()

  const pending = run().finally(() => {
    if (readCache.inFlight.get(cacheKey) === pending)
      readCache.inFlight.delete(cacheKey)
  })
  readCache.inFlight.set(cacheKey, pending)
  return pending
}

/** Run searches across several Wildloop collections in parallel. */
export async function multiSearchCollections(
  queries: Partial<Record<SearchhqCollectionKey, SearchhqQuery>>,
  deps: SearchhqDeps = {},
): Promise<Partial<Record<SearchhqCollectionKey, SearchhqSearchResult | null>>> {
  const entries = Object.entries(queries) as Array<[SearchhqCollectionKey, SearchhqQuery]>
  const results = await Promise.all(entries.map(async ([key, query]) => [key, await searchCollection(key, query, deps)] as const))
  return Object.fromEntries(results) as Partial<Record<SearchhqCollectionKey, SearchhqSearchResult | null>>
}

// ── Health & Admin / Sync Operations ─────────────────────────────────────────

export async function searchhqHealth(deps: SearchhqDeps = {}): Promise<SearchhqHealthStatus> {
  const cfg = deps.config ?? resolveSearchhqConfig()
  if (!cfg.enabled)
    return { configured: false, ok: false, detail: 'not_configured' }

  const started = (deps.now ?? Date.now)()
  const doFetch = deps.fetch ?? fetch
  try {
    const res = await doFetch(`${cfg.baseUrl}/health`, {
      method: 'GET',
      headers: authHeaders(cfg, 'read'),
      signal: AbortSignal.timeout(Math.max(cfg.timeoutMs, 2000)),
    })
    const latencyMs = Math.max(0, Math.round((deps.now ?? Date.now)() - started))
    if (!res.ok)
      return { configured: true, ok: false, baseUrl: cfg.baseUrl, latencyMs, detail: `HTTP ${res.status}` }
    const body = await res.json().catch(() => ({})) as { ok?: boolean, status?: string }
    const ok = body.ok === true || body.status === 'available' || body.status === 'ok'
    return { configured: true, ok, baseUrl: cfg.baseUrl, latencyMs, detail: ok ? 'ok' : String(body.status ?? 'unhealthy') }
  }
  catch (error) {
    const latencyMs = Math.max(0, Math.round((deps.now ?? Date.now)() - started))
    return {
      configured: true,
      ok: false,
      baseUrl: cfg.baseUrl,
      latencyMs,
      detail: error instanceof Error ? error.message : 'unreachable',
    }
  }
}

/** Ensure a collection exists with the exact Wildloop schema (idempotent: 409 is accepted). */
export async function ensureCollection(
  key: SearchhqCollectionKey,
  options: { physicalName?: string } = {},
  deps: SearchhqDeps = {},
): Promise<{ name: string, created: boolean }> {
  const cfg = deps.config ?? resolveSearchhqConfig()
  if (!cfg.enabled)
    throw new Error('SearchHQ is not configured. Run `buddy hq:connect searchhq` or set ZIG_SEARCH_URL.')

  const schema = SEARCHHQ_COLLECTIONS[key]
  const name = options.physicalName ?? collectionName(key, cfg)
  const doFetch = deps.fetch ?? fetch
  const res = await doFetch(`${cfg.baseUrl}/v1/collections/${encodeURIComponent(name)}`, {
    method: 'PUT',
    headers: authHeaders(cfg, 'write'),
    body: JSON.stringify({
      id: schema.id,
      fields: schema.fields,
      columns: schema.columns,
      ...(schema.stem && schema.stem !== 'none' ? { text: { stem: schema.stem } } : {}),
    }),
    signal: AbortSignal.timeout(cfg.syncTimeoutMs),
  })

  if (res.status === 409)
    return { name, created: false }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`SearchHQ create collection "${name}" failed (${res.status}): ${text.slice(0, 200)}`)
  }
  return { name, created: true }
}

/** Upsert a batch of documents via NDJSON. */
export async function upsertDocuments(
  collection: string,
  documents: Array<Record<string, unknown>>,
  deps: SearchhqDeps = {},
): Promise<{ put: number, failed: number, refused: number }> {
  if (!documents.length)
    return { put: 0, failed: 0, refused: 0 }
  const cfg = deps.config ?? resolveSearchhqConfig()
  if (!cfg.enabled)
    return { put: 0, failed: 0, refused: 0 }

  const doFetch = deps.fetch ?? fetch
  const ndjson = `${documents.map(doc => JSON.stringify(doc)).join('\n')}\n`
  const res = await doFetch(`${cfg.baseUrl}/v1/collections/${encodeURIComponent(collection)}/documents`, {
    method: 'POST',
    headers: authHeaders(cfg, 'write', 'application/x-ndjson'),
    body: ndjson,
    signal: AbortSignal.timeout(cfg.syncTimeoutMs),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`SearchHQ upsert "${collection}" failed (${res.status}): ${text.slice(0, 200)}`)
  }
  const body = await res.json().catch(() => ({})) as { put?: number, indexed?: number, failed?: number, refused?: number }
  return {
    put: Number(body.put ?? body.indexed ?? documents.length),
    failed: Number(body.failed ?? 0),
    refused: Number(body.refused ?? 0),
  }
}

/** Delete one document by id (ignores 404). */
export async function deleteSearchDocument(
  key: SearchhqCollectionKey,
  id: string | number,
  deps: SearchhqDeps = {},
): Promise<boolean> {
  const cfg = deps.config ?? resolveSearchhqConfig()
  if (!cfg.enabled)
    return false
  const name = collectionName(key, cfg)
  const doFetch = deps.fetch ?? fetch
  const res = await doFetch(`${cfg.baseUrl}/v1/collections/${encodeURIComponent(name)}/documents/${encodeURIComponent(String(id))}`, {
    method: 'DELETE',
    headers: authHeaders(cfg, 'write'),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  })
  return res.ok || res.status === 404
}

/** Push domain synonyms and attach the synonym set to the collection. */
export async function pushSynonyms(
  key: SearchhqCollectionKey,
  items: SearchhqSynonymItem[],
  options: { physicalName?: string } = {},
  deps: SearchhqDeps = {},
): Promise<void> {
  if (!items.length)
    return
  const cfg = deps.config ?? resolveSearchhqConfig()
  if (!cfg.enabled)
    return
  const name = options.physicalName ?? collectionName(key, cfg)
  const setName = collectionName(key, cfg)
  const doFetch = deps.fetch ?? fetch

  const putRes = await doFetch(`${cfg.baseUrl}/synonym_sets/${encodeURIComponent(setName)}`, {
    method: 'PUT',
    headers: authHeaders(cfg, 'write'),
    body: JSON.stringify({ items }),
    signal: AbortSignal.timeout(cfg.syncTimeoutMs),
  })
  if (!putRes.ok) {
    const text = await putRes.text().catch(() => '')
    throw new Error(`SearchHQ synonym set "${setName}" failed (${putRes.status}): ${text.slice(0, 200)}`)
  }

  const patchRes = await doFetch(`${cfg.baseUrl}/collections/${encodeURIComponent(name)}`, {
    method: 'PATCH',
    headers: authHeaders(cfg, 'write'),
    body: JSON.stringify({ synonym_sets: [setName] }),
    signal: AbortSignal.timeout(cfg.syncTimeoutMs),
  })
  if (!patchRes.ok) {
    const text = await patchRes.text().catch(() => '')
    throw new Error(`SearchHQ attach synonyms to "${name}" failed (${patchRes.status}): ${text.slice(0, 200)}`)
  }
}

/** Atomically point an alias at a freshly built physical collection. */
export async function swapCollectionAlias(
  alias: string,
  physicalCollection: string,
  deps: SearchhqDeps = {},
): Promise<void> {
  const cfg = deps.config ?? resolveSearchhqConfig()
  if (!cfg.enabled)
    return
  const doFetch = deps.fetch ?? fetch
  const res = await doFetch(`${cfg.baseUrl}/v1/aliases/${encodeURIComponent(alias)}`, {
    method: 'PUT',
    headers: authHeaders(cfg, 'write'),
    body: JSON.stringify({ collection: physicalCollection }),
    signal: AbortSignal.timeout(cfg.syncTimeoutMs),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`SearchHQ swap alias "${alias}" -> "${physicalCollection}" failed (${res.status}): ${text.slice(0, 200)}`)
  }
}

/**
 * Notify SearchHQ's control plane (`POST /api/v1/indexes/sync`) that an index
 * sync completed so it is recorded in the project's audit log. Best-effort:
 * returns false and never throws when unreachable or when talking to a
 * standalone zig-search server.
 */
export async function reportSearchhqIndexSync(
  meta: { deploymentId?: string, commitSha?: string } = {},
  deps: SearchhqDeps = {},
): Promise<boolean> {
  const cfg = deps.config ?? resolveSearchhqConfig()
  if (!cfg.enabled || !cfg.writeKey || !cfg.controlUrl)
    return false
  const doFetch = deps.fetch ?? fetch
  try {
    const res = await doFetch(`${cfg.controlUrl}/api/v1/indexes/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${cfg.writeKey}`,
      },
      body: JSON.stringify({
        ...(meta.deploymentId ? { deploymentId: meta.deploymentId } : {}),
        ...(meta.commitSha ? { commitSha: meta.commitSha } : {}),
      }),
      signal: AbortSignal.timeout(3000),
    })
    return res.ok
  }
  catch {
    return false
  }
}

/** List collections and their document counts from SearchHQ. */
export async function listSearchhqCollections(deps: SearchhqDeps = {}): Promise<Array<{ name: string, documents: number }>> {
  const cfg = deps.config ?? resolveSearchhqConfig()
  if (!cfg.enabled)
    return []
  const doFetch = deps.fetch ?? fetch
  const res = await doFetch(`${cfg.baseUrl}/v1/collections`, {
    method: 'GET',
    headers: authHeaders(cfg, 'read'),
    signal: AbortSignal.timeout(cfg.syncTimeoutMs),
  })
  if (!res.ok)
    return []
  const body = await res.json().catch(() => ({})) as { collections?: Array<{ name: string, documents?: number }> }
  return (body.collections ?? []).map(c => ({ name: c.name, documents: Number(c.documents ?? 0) }))
}

// ── Document Builders ────────────────────────────────────────────────────────

export function toTrailSearchDoc(row: Record<string, unknown>, whole?: { distance?: number, elevation?: number, difficulty?: string } | null): Record<string, unknown> {
  const lat = Number(row.latitude)
  const lng = Number(row.longitude)
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)
  const distance = Number(row.distance ?? 0) || 0
  const elevation = Number(row.elevation ?? 0) || 0
  const difficulty = String(row.difficulty ?? 'moderate')
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    location: String(row.location ?? ''),
    state_name: String(row.state_name ?? row.stateName ?? ''),
    managed_by: String(row.managed_by ?? row.managedBy ?? ''),
    tags: String(row.tags ?? ''),
    allowed_uses: String(row.allowed_uses ?? row.allowedUses ?? ''),
    description: String(row.description ?? '').slice(0, 1200),
    country: String(row.country ?? '').toUpperCase(),
    state: String(row.state ?? '').toUpperCase(),
    difficulty,
    route_type: String(row.route_type ?? row.routeType ?? ''),
    source: String(row.source ?? 'manual'),
    distance,
    elevation,
    rating: Number(row.rating ?? 0) || 0,
    review_count: Number(row.review_count ?? row.reviewCount ?? 0) || 0,
    browse_band: Number(row.browse_band ?? 2) || 2,
    dogs_allowed: row.dogs_allowed || row.dogsAllowed ? 1 : 0,
    wheelchair_accessible: row.wheelchair_accessible || row.wheelchairAccessible ? 1 : 0,
    national_trail: row.national_trail || row.nationalTrail ? 1 : 0,
    ...(hasCoords ? { coords: [lat, lng] } : {}),
    whole_distance: Number(whole?.distance ?? distance) || 0,
    whole_elevation: Number(whole?.elevation ?? elevation) || 0,
    whole_difficulty: String(whole?.difficulty ?? difficulty),
  }
}

export function toPlaceSearchDoc(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: String(row.id),
    kind: String(row.kind ?? 'place'),
    label: String(row.label ?? ''),
    state: String(row.state ?? '').toUpperCase(),
    state_name: String(row.state_name ?? ''),
    country: String(row.country ?? '').toUpperCase(),
    trail_count: Number(row.trail_count ?? 0) || 0,
  }
}

export function toAthleteSearchDoc(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    location: String(row.location ?? ''),
    bio: String(row.bio ?? '').slice(0, 400),
    avatar: row.avatar ? String(row.avatar) : '',
    activity_count: Number(row.activity_count ?? 0) || 0,
    follower_count: Number(row.follower_count ?? 0) || 0,
    territories_owned: Number(row.territories_owned ?? 0) || 0,
    total_area_owned: Number(row.total_area_owned ?? 0) || 0,
  }
}

export function toClubSearchDoc(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    location: String(row.location ?? ''),
    description: String(row.description ?? '').slice(0, 500),
    club_type: String(row.club_type ?? row.type ?? 'Running'),
    is_private: row.is_private || row.isPrivate ? 1 : 0,
    member_count: Number(row.member_count ?? row.memberCount ?? 0) || 0,
    creator_id: Number(row.creator_id ?? row.creatorId ?? 0) || 0,
  }
}

export function toEventSearchDoc(row: Record<string, unknown>): Record<string, unknown> {
  const startMs = Date.parse(String(row.start_time ?? row.startTime ?? ''))
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    location: String(row.location ?? ''),
    description: String(row.description ?? '').slice(0, 600),
    event_type: String(row.event_type ?? row.type ?? 'backyard'),
    status: String(row.status ?? 'scheduled'),
    visibility: String(row.visibility ?? 'public'),
    club_id: Number(row.club_id ?? row.clubId ?? 0) || 0,
    host_id: Number(row.host_id ?? row.hostId ?? 0) || 0,
    start_time: String(row.start_time ?? row.startTime ?? ''),
    start_time_ts: Number.isFinite(startMs) ? Math.floor(startMs / 1000) : 0,
  }
}

// ── Trail Filter & Sort Builders ─────────────────────────────────────────────

export interface TrailSearchFilters {
  country?: string
  state?: string
  difficulty?: string
  routeType?: string
  source?: string
  minDistance?: number | null
  maxDistance?: number | null
  minElevation?: number | null
  maxElevation?: number | null
  minRating?: number | null
  dogsAllowed?: boolean
  accessible?: boolean
  nationalTrail?: boolean
  box?: { minLat: number, maxLat: number, minLng: number, maxLng: number } | null
}

/** Build a SearchHQ native filter expression for the `trails` collection. */
export function buildTrailSearchFilter(filters: TrailSearchFilters): string | undefined {
  const clauses: string[] = []
  if (filters.country)
    clauses.push(`country = ${escapeFilterValue(filters.country.toUpperCase())}`)
  if (filters.state)
    clauses.push(`state = ${escapeFilterValue(filters.state.toUpperCase())}`)
  if (filters.difficulty)
    clauses.push(`whole_difficulty = ${escapeFilterValue(filters.difficulty)}`)
  if (filters.routeType)
    clauses.push(`route_type = ${escapeFilterValue(filters.routeType)}`)
  if (filters.source)
    clauses.push(`source = ${escapeFilterValue(filters.source)}`)
  if (typeof filters.minDistance === 'number' && Number.isFinite(filters.minDistance))
    clauses.push(`whole_distance >= ${filters.minDistance}`)
  if (typeof filters.maxDistance === 'number' && Number.isFinite(filters.maxDistance))
    clauses.push(`whole_distance <= ${filters.maxDistance}`)
  if (typeof filters.minElevation === 'number' && Number.isFinite(filters.minElevation))
    clauses.push(`whole_elevation >= ${filters.minElevation}`)
  if (typeof filters.maxElevation === 'number' && Number.isFinite(filters.maxElevation))
    clauses.push(`whole_elevation <= ${filters.maxElevation}`)
  if (typeof filters.minRating === 'number' && Number.isFinite(filters.minRating) && filters.minRating > 0)
    clauses.push(`rating >= ${Math.min(filters.minRating, 5)}`)
  if (filters.dogsAllowed)
    clauses.push('dogs_allowed = 1')
  if (filters.accessible)
    clauses.push('wheelchair_accessible = 1')
  if (filters.nationalTrail)
    clauses.push('national_trail = 1')
  if (filters.box) {
    const { minLat, minLng, maxLat, maxLng } = filters.box
    clauses.push(`geo_box(coords, ${minLat}, ${minLng}, ${maxLat}, ${maxLng})`)
  }
  return clauses.length > 0 ? clauses.join(' AND ') : undefined
}

/** Map a Wildloop catalog sort name to a zig-search sort string (or undefined for text relevance). */
export function buildTrailSearchSort(sort: string | null | undefined, origin?: { lat: number, lng: number } | null): string | undefined {
  switch (sort) {
    case 'distance':
      return 'whole_distance'
    case 'longest':
      return '-whole_distance'
    case 'rating':
      return '-rating,-review_count'
    case 'popular':
      return '-review_count,-rating'
    case 'nearest':
      return origin ? `coords@${origin.lat}:${origin.lng}` : undefined
    default:
      // For featured/text searches, let SearchHQ's relevance ranking lead, with
      // rating/review popularity breaking ties naturally via the engine's score.
      return undefined
  }
}

// ── Non-blocking live write sync helpers ─────────────────────────────────────

function fireAndForget(task: Promise<unknown>, label: string): void {
  void task.catch((error: unknown) => {
    log.warn(`[searchhq] live sync ${label} skipped: ${error instanceof Error ? error.message : String(error)}`)
  })
}

export function syncClubToSearchhq(club: Record<string, unknown>, deps?: SearchhqDeps): void {
  const cfg = deps?.config ?? resolveSearchhqConfig()
  if (!cfg.enabled)
    return
  fireAndForget(upsertDocuments(collectionName('clubs', cfg), [toClubSearchDoc(club)], deps), `club:${club.id}`)
}

export function removeClubFromSearchhq(clubId: number, deps?: SearchhqDeps): void {
  const cfg = deps?.config ?? resolveSearchhqConfig()
  if (!cfg.enabled)
    return
  fireAndForget(deleteSearchDocument('clubs', clubId, deps), `delete club:${clubId}`)
}

export function syncEventToSearchhq(event: Record<string, unknown>, deps?: SearchhqDeps): void {
  const cfg = deps?.config ?? resolveSearchhqConfig()
  if (!cfg.enabled)
    return
  fireAndForget(upsertDocuments(collectionName('events', cfg), [toEventSearchDoc(event)], deps), `event:${event.id}`)
}

export function syncAthleteToSearchhq(athlete: Record<string, unknown>, deps?: SearchhqDeps): void {
  const cfg = deps?.config ?? resolveSearchhqConfig()
  if (!cfg.enabled)
    return
  fireAndForget(upsertDocuments(collectionName('athletes', cfg), [toAthleteSearchDoc(athlete)], deps), `athlete:${athlete.id}`)
}

export function syncTrailToSearchhq(trail: Record<string, unknown>, whole?: { distance?: number, elevation?: number, difficulty?: string } | null, deps?: SearchhqDeps): void {
  const cfg = deps?.config ?? resolveSearchhqConfig()
  if (!cfg.enabled)
    return
  fireAndForget(upsertDocuments(collectionName('trails', cfg), [toTrailSearchDoc(trail, whole)], deps), `trail:${trail.id}`)
}
