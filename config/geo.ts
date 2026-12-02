const values = typeof Bun !== 'undefined' ? Bun.env : process.env

/**
 * Place search, `/api/geo/search`.
 *
 * `search.source` chooses who answers first:
 *
 * - `gazetteer` (the default): the GeoNames gazetteer on this server, towns
 *   and cities only.
 * - `mapshq`: MapsHQ first, for street addresses as well, with the gazetteer
 *   answering whenever MapsHQ is slow, unreachable, refuses or finds nothing.
 *
 * Switching to MapsHQ: connect the app (`buddy hq:connect mapshq`, which
 * writes `MAPSHQ_KEY`, a secret key, to the environment), then set
 * `GEO_SEARCH_SOURCE=mapshq`. Without a key the gazetteer stays in charge.
 * `/api/geo/reverse` stays on the gazetteer either way.
 */
export default {
  search: {
    source: (values.GEO_SEARCH_SOURCE === 'mapshq' ? 'mapshq' : 'gazetteer') as 'mapshq' | 'gazetteer',
  },
  mapshq: {
    /** The MapsHQ API, `https://api.mapshq.org` unless a staging host is named. */
    url: values.MAPSHQ_URL || 'https://api.mapshq.org',
    /** A secret key: this server calls MapsHQ, the browser never does. */
    key: values.MAPSHQ_KEY || '',
    /** How long MapsHQ gets before the gazetteer answers instead. */
    timeoutMs: Number(values.MAPSHQ_SEARCH_TIMEOUT_MS) || 1500,
    /** How long a MapsHQ answer is reused for the same query. */
    cacheMs: Number(values.MAPSHQ_SEARCH_CACHE_MS) || 60_000,
  },
}
