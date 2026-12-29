import type { ExecutionContext, R2Bucket, R2GetOptions, R2Object, R2ObjectBody, R2Range } from 'ts-maps/worker'
import type { KeyStatus, UsageSink } from '../../cloud/workers/mapshq-tiles'
import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { TileType, writePMTiles } from 'ts-maps/pmtiles'
import { createTileWorker } from 'ts-maps/worker'
import { authorizeMapsHQ, forgetKeys, MAPSHQ_TILEJSON, originAllowed, sha256Hex } from '../../cloud/workers/mapshq-tiles'
import tilesWorker, { tileWorkerOptions } from '../../cloud/workers/tiles'
import { keyedTileJsonProblem } from '../../scripts/tiles/health'

// The tiles Worker on its two hostnames: tiles.wildloop.org exactly as it was
// before the MapsHQ hooks, tiles.mapshq.org keyed, counted and branded.

const ARCHIVE = 'planet/20261129.pmtiles'
const PUBLISHED = {
  tilejson: '3.0.0',
  name: 'Wildloop',
  version: '20261129',
  scheme: 'xyz',
  tiles: [`pmtiles://https://tiles.wildloop.org/${ARCHIVE}`],
  minzoom: 0,
  maxzoom: 2,
  vector_layers: [],
  attribution: '<a href="https://wildloop.org/map-attribution">Data attribution</a> | &copy; <a href="https://wildloop.org/map-attribution">Wildloop</a> &copy; <a href="https://openmaptiles.org/">OpenMapTiles</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}

class MemoryBucket implements R2Bucket {
  readonly objects = new Map<string, Uint8Array>()
  readonly writes: string[] = []

  async put(key: string, bytes: ArrayBuffer | Uint8Array | string): Promise<unknown> {
    this.writes.push(key)
    this.objects.set(key, typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
    return undefined
  }

  private meta(key: string, bytes: Uint8Array, range?: R2Range): R2Object {
    return {
      key,
      size: bytes.length,
      etag: `etag-${key}`,
      httpEtag: `"etag-${key}"`,
      uploaded: new Date('2026-11-29T00:00:00Z'),
      httpMetadata: { contentType: key.endsWith('.json') ? 'application/json' : 'application/octet-stream' },
      range,
      writeHttpMetadata: headers => headers.set('Content-Type', key.endsWith('.json') ? 'application/json' : 'application/octet-stream'),
    }
  }

  async head(key: string): Promise<R2Object | null> {
    const bytes = this.objects.get(key)
    return bytes ? this.meta(key, bytes) : null
  }

  async get(key: string, options: R2GetOptions = {}): Promise<R2ObjectBody | R2Object | null> {
    const bytes = this.objects.get(key)
    if (!bytes)
      return null
    const range = options.range
    let start = 0
    let end = bytes.length
    if (range?.suffix !== undefined) {
      start = Math.max(0, bytes.length - range.suffix)
    }
    else if (range) {
      start = range.offset ?? 0
      if (range.length !== undefined)
        end = Math.min(bytes.length, start + range.length)
    }
    const slice = bytes.slice(start, end)
    return { ...this.meta(key, bytes, range), body: new Response(slice).body!, arrayBuffer: async () => slice.buffer, text: async () => new TextDecoder().decode(slice) }
  }
}

class MemoryKeys {
  readonly reads: string[] = []
  constructor(readonly statuses: Record<string, KeyStatus>) {}
  async get(hash: string): Promise<unknown> {
    this.reads.push(hash)
    return this.statuses[hash] ?? null
  }
}

function usageSink(): UsageSink & { points: Array<{ indexes?: string[], blobs?: string[], doubles?: number[] }> } {
  const points: Array<{ indexes?: string[], blobs?: string[], doubles?: number[] }> = []
  return { points, writeDataPoint: point => void points.push(point) }
}

const KEY = 'mapshq_pk_live_good'
const REVOKED = 'mapshq_pk_live_revoked'
const RESTRICTED = 'mapshq_pk_live_restricted'
const WILDCARD = 'mapshq_pk_live_wildcard'
const EXPIRING = 'mapshq_pk_live_expiring'
const EXPIRES_AT = Date.parse('2030-01-01T00:00:00Z')

let bucket: MemoryBucket
let keys: MemoryKeys
let usage: ReturnType<typeof usageSink>

async function makeBucket(): Promise<MemoryBucket> {
  const b = new MemoryBucket()
  const tiles = [{ z: 0, x: 0, y: 0, data: new Uint8Array([1, 2, 3, 4]) }, { z: 1, x: 0, y: 0, data: new Uint8Array([5, 6, 7]) }, { z: 2, x: 1, y: 1, data: new Uint8Array([8, 9]) }]
  await b.put(ARCHIVE, await writePMTiles(tiles, { tileType: TileType.Mvt, bounds: [-180, -85, 180, 85] }))
  await b.put('tiles.json', JSON.stringify(PUBLISHED))
  b.writes.length = 0
  return b
}

// The tile store's public origin is asked before the archive; answer that it
// has nothing, so the archive is read, as for a tile no data center cut yet.
const realFetch = globalThis.fetch
globalThis.fetch = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch
afterAll(() => {
  globalThis.fetch = realFetch
})

beforeEach(async () => {
  forgetKeys()
  bucket = await makeBucket()
  keys = new MemoryKeys({
    [await sha256Hex(KEY)]: { active: true },
    [await sha256Hex(REVOKED)]: { active: false },
    [await sha256Hex(RESTRICTED)]: { active: true, origins: ['https://shop.example'] },
    [await sha256Hex(WILDCARD)]: { active: true, origins: ['https://*.example.com'] },
    [await sha256Hex(EXPIRING)]: { active: true, origins: [], expires: EXPIRES_AT },
  })
  usage = usageSink()
})

async function call(worker: { fetch: (r: Request, e: object, c: ExecutionContext) => Promise<Response> }, url: string, init: RequestInit = {}, env: object = { TILES: bucket, MAPSHQ_KEYS: keys, MAPSHQ_TILE_USAGE: usage }): Promise<{ status: number, headers: Record<string, string>, body: string, bytes: string }> {
  const waiting: Promise<unknown>[] = []
  const response = await worker.fetch(new Request(url, init), env, { waitUntil: p => void waiting.push(p) })
  const buffer = new Uint8Array(await response.arrayBuffer())
  await Promise.all(waiting)
  const headers = Object.fromEntries([...response.headers.entries()].filter(([name]) => name !== 'date'))
  return { status: response.status, headers, body: new TextDecoder().decode(buffer), bytes: new Bun.CryptoHasher('sha256').update(buffer).digest('hex') }
}

describe('tiles.wildloop.org is unchanged', () => {
  // The Worker exactly as it was configured before the MapsHQ hooks.
  const before = createTileWorker({ binding: 'TILES', tileStore: { origin: 'https://tiles-origin.wildloop.org' } })

  it.each([
    'https://tiles.wildloop.org/tiles.json',
    `https://tiles.wildloop.org/${ARCHIVE.replace('.pmtiles', '')}/0/0/0.pbf`,
    `https://tiles.wildloop.org/${ARCHIVE.replace('.pmtiles', '')}/2/1/1.pbf`,
    `https://tiles.wildloop.org/${ARCHIVE.replace('.pmtiles', '')}/2/3/3.pbf`,
  ])('%s: same status, headers and body hash', async (url) => {
    const old = await call(before, url, {}, { TILES: await makeBucket() })
    const now = await call(tilesWorker, url)
    expect(now).toEqual(old)
    expect(now.status).toBeLessThan(500)
  })

  it('needs no key and records no usage', async () => {
    const tilejson = await call(tilesWorker, 'https://tiles.wildloop.org/tiles.json')
    expect(tilejson.status).toBe(200)
    expect(JSON.parse(tilejson.body).name).toBe('Wildloop')
    expect(keys.reads).toEqual([])
    expect(usage.points).toEqual([])
  })

  it('works with no MapsHQ bindings at all', async () => {
    expect((await call(tilesWorker, 'https://tiles.wildloop.org/tiles.json', {}, { TILES: bucket })).status).toBe(200)
  })
})

describe('tiles.mapshq.org', () => {
  const host = 'https://tiles.mapshq.org'
  const tile = `${host}/${ARCHIVE.replace('.pmtiles', '')}/0/0/0.pbf`

  it('refuses a request without a key, as MapsHQ problem JSON that is never cached', async () => {
    const res = await call(tilesWorker, tile)
    expect(res.status).toBe(401)
    expect(res.headers['content-type']).toBe('application/problem+json')
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.headers['access-control-allow-origin']).toBe('*')
    expect(JSON.parse(res.body)).toMatchObject({ code: 'missing_key', status: 401, type: 'https://mapshq.org/errors/missing_key' })
    expect(usage.points).toEqual([])
  })

  it('refuses unknown, revoked and malformed keys', async () => {
    for (const key of ['mapshq_pk_unknown', REVOKED, 'not-a-key']) {
      const res = await call(tilesWorker, tile, { headers: { 'X-MapsHQ-Key': key } })
      expect([res.status, JSON.parse(res.body).code]).toEqual([401, 'invalid_key'])
    }
  })

  it('refuses a secret key in a URL, and a secret key at all', async () => {
    expect(JSON.parse((await call(tilesWorker, `${tile}?key=mapshq_sk_live_x`)).body).code).toBe('secret_key_in_url')
    expect(JSON.parse((await call(tilesWorker, tile, { headers: { 'X-MapsHQ-Key': 'mapshq_sk_live_x' } })).body).code).toBe('scope_not_allowed')
  })

  it('refuses a key used from an origin it does not list', async () => {
    const elsewhere = await call(tilesWorker, tile, { headers: { 'X-MapsHQ-Key': RESTRICTED, 'Origin': 'https://evil.example' } })
    expect([elsewhere.status, JSON.parse(elsewhere.body).code]).toEqual([403, 'origin_not_allowed'])
    const allowed = await call(tilesWorker, tile, { headers: { 'X-MapsHQ-Key': RESTRICTED, 'Referer': 'https://shop.example/checkout' } })
    expect(allowed.status).toBe(200)
  })

  it('matches subdomain wildcards as MapsHQ does', async () => {
    const sub = await call(tilesWorker, tile, { headers: { 'X-MapsHQ-Key': WILDCARD, 'Origin': 'https://maps.example.com' } })
    expect(sub.status).toBe(200)
    for (const origin of ['https://example.com', 'http://maps.example.com', 'https://maps.example.com.evil.example']) {
      const res = await call(tilesWorker, tile, { headers: { 'X-MapsHQ-Key': WILDCARD, 'Origin': origin } })
      expect([origin, res.status]).toEqual([origin, 403])
    }
  })

  it('refuses a key past its expiry, even one it remembers', async () => {
    const before = await authorizeMapsHQ(new Request(tile, { headers: { 'X-MapsHQ-Key': EXPIRING } }), { MAPSHQ_KEYS: keys } as never, EXPIRES_AT - 1)
    expect(before).toEqual({ context: { keyHash: await sha256Hex(EXPIRING) } })
    const after = await authorizeMapsHQ(new Request(tile, { headers: { 'X-MapsHQ-Key': EXPIRING } }), { MAPSHQ_KEYS: keys } as never, EXPIRES_AT)
    expect(after instanceof Response && after.status).toBe(401)
    expect(keys.reads).toHaveLength(1)
  })

  it('serves the same tile bytes as tiles.wildloop.org to a valid key, in the header or the URL', async () => {
    const wildloop = await call(tilesWorker, tile.replace(host, 'https://tiles.wildloop.org'))
    const byHeader = await call(tilesWorker, tile, { headers: { 'X-MapsHQ-Key': KEY } })
    const byQuery = await call(tilesWorker, `${tile}?key=${KEY}`)
    expect(byHeader.status).toBe(200)
    expect(byHeader.bytes).toBe(wildloop.bytes)
    expect(byQuery.bytes).toBe(wildloop.bytes)
  })

  it('records each tile and TileJSON served to a key, by the key\'s hash', async () => {
    await call(tilesWorker, tile, { headers: { 'X-MapsHQ-Key': KEY } })
    await call(tilesWorker, `${host}/tiles.json?key=${KEY}`)
    const hash = await sha256Hex(KEY)
    expect(usage.points.map(p => [p.indexes, p.blobs?.[0], p.doubles?.[0]])).toEqual([[[hash], 'tile', 1], [[hash], 'tilejson', 1]])
    expect(JSON.stringify(usage.points)).not.toContain(KEY)
  })

  it('presents MapsHQ\'s name and attribution, with tile URLs on its own host', async () => {
    const res = await call(tilesWorker, `${host}/tiles.json`, { headers: { 'X-MapsHQ-Key': KEY } })
    const doc = JSON.parse(res.body)
    expect(doc.name).toBe('MapsHQ')
    expect(doc.attribution).toBe(MAPSHQ_TILEJSON.attribution)
    expect(doc.attribution).toContain('OpenStreetMap contributors')
    expect(doc.attribution).toContain('OpenMapTiles')
    expect(doc.attribution).not.toContain('Wildloop')
    expect(JSON.stringify(doc.tiles)).toContain('tiles.mapshq.org')
    expect(JSON.stringify(doc.tiles)).not.toContain('tiles.wildloop.org')
  })

  it('puts the key it was asked with into its tile links, and only on this host', async () => {
    const keyed = JSON.parse((await call(tilesWorker, `${host}/tiles.json?key=${KEY}`)).body)
    expect(keyedTileJsonProblem(keyed, host, KEY)).toBeNull()
    const followed = await call(tilesWorker, keyed.tiles[0].replace('{z}/{x}/{y}', '0/0/0'))
    expect(followed.status).toBe(200)
    // A key sent as a header stays out of URLs, and Wildloop's links have none.
    expect((await call(tilesWorker, `${host}/tiles.json`, { headers: { 'X-MapsHQ-Key': KEY } })).body).not.toContain(KEY)
    expect((await call(tilesWorker, `https://tiles.wildloop.org/tiles.json`)).body).not.toContain('key=')
  })

  it('refuses everything while no key store is bound: no key can be checked', async () => {
    const res = await call(tilesWorker, tile, { headers: { 'X-MapsHQ-Key': KEY } }, { TILES: bucket })
    expect([res.status, JSON.parse(res.body).code]).toEqual([503, 'unavailable'])
  })

  it('allows the key header in a preflight', async () => {
    const res = await call(tilesWorker, tile, { method: 'OPTIONS', headers: { 'Origin': 'https://shop.example', 'Access-Control-Request-Headers': 'x-mapshq-key' } })
    expect(res.status).toBe(204)
    expect(res.headers['access-control-allow-headers']!.toLowerCase()).toContain('x-mapshq-key')
  })

  it('leaves the bucket untouched: no object written but tiles the store keeps for every host', async () => {
    await call(tilesWorker, tile, { headers: { 'X-MapsHQ-Key': KEY } })
    await call(tilesWorker, `${host}/tiles.json`, { headers: { 'X-MapsHQ-Key': KEY } })
    expect(bucket.writes.every(key => key.startsWith('_tiles/'))).toBe(true)
    expect(JSON.parse(new TextDecoder().decode(bucket.objects.get('tiles.json')!))).toEqual(PUBLISHED)
  })

  it('shares one cache-key origin across both hosts', () => {
    expect(tileWorkerOptions.cacheOrigin).toBe('https://tiles.wildloop.org')
  })

  it('coalesces concurrent cold KV lookups for the same key into one read', async () => {
    const responses = await Promise.all(
      Array.from({ length: 16 }, () => call(tilesWorker, tile, { headers: { 'X-MapsHQ-Key': KEY } })),
    )
    expect(responses.every(r => r.status === 200)).toBe(true)
    expect(keys.reads).toHaveLength(1)
  })
})

describe('originAllowed, MapsHQ\'s origin rule', () => {
  it.each([
    ['https://shop.example', ['https://shop.example'], true],
    ['https://shop.example', ['HTTPS://Shop.Example/'], true],
    ['https://shop.example:8443', ['https://shop.example'], false],
    ['https://a.b.example.com', ['https://*.example.com'], true],
    ['https://example.com', ['https://*.example.com'], false],
    ['http://a.example.com', ['https://*.example.com'], false],
    ['https://anything.test', ['*'], true],
    ['not a url', ['*'], false],
  ] as const)('%s against %j is %s', (origin, allowed, expected) => {
    expect(originAllowed(origin, allowed)).toBe(expected)
  })
})
