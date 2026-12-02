/**
 * https://tiles.wildloop.org: the map's tiles, cut out of the planet archive
 * in the wildloop-tiles R2 bucket and cached at Cloudflare's edge one tile at
 * a time.
 *
 * Without this the browser read the 84 GB archive with range requests straight
 * from R2, and nothing could cache pieces of a file that size: every tile went
 * back to the bucket. Here each `/{archive}/{z}/{x}/{y}.pbf` is answered once
 * from R2 and from the edge cache after that, and the archive's name (its
 * build date) is in the path, so a tile URL never changes meaning.
 *
 * It answers on tiles.wildloop.org and tiles.mapshq.org alike: one archive,
 * one bucket, tile URLs in tiles.json built from whichever host was asked.
 *
 * Deployed by `buddy deploy` from config/cloud.ts `infrastructure.workers`.
 */
import type { TileWorkerOptions } from 'ts-maps/worker'
import { createTileWorker } from 'ts-maps/worker'
import { authorizeMapsHQ, MAPSHQ_KEY_HEADER, MAPSHQ_TILEJSON, MAPSHQ_TILES_HOST, recordMapsHQUsage } from './mapshq-tiles'

export const tileWorkerOptions: TileWorkerOptions = {
  binding: 'TILES',
  // A tile cut once is stored back in the bucket, and every other data center
  // fetches it from tiles-origin through the CDN (tiered cache) rather than
  // cutting it out of the archive again.
  tileStore: { origin: 'https://tiles-origin.wildloop.org' },
  // Both hostnames share the edge cache's tiles under Wildloop's origin, the
  // one they were always keyed on, so tiles.wildloop.org's keys do not change
  // and a tile first served on either host is a hit on the other.
  cacheOrigin: 'https://tiles.wildloop.org',
  // tiles.mapshq.org only (cloud/workers/mapshq-tiles.ts): the key check, the
  // usage records and the MapsHQ TileJSON. Each returns at once for
  // tiles.wildloop.org, which is served exactly as before.
  authorize: (request, env) => authorizeMapsHQ(request, env),
  onServed: (event, env) => recordMapsHQUsage(event, env),
  allowHeaders: [MAPSHQ_KEY_HEADER],
  hosts: { [MAPSHQ_TILES_HOST]: MAPSHQ_TILEJSON },
  // The MapsHQ attribution carries the data credits itself, in place of the
  // published Wildloop line. Hosts without one keep the published line.
  replaceAttribution: true,
}

export default createTileWorker(tileWorkerOptions)
