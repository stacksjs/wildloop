/**
 * Coverage summary for the trail catalog.
 *
 * The catalog is built by a long-running national ingest, so "how much of the
 * country is in here?" is a question both the user and the operator ask. The
 * numbers come from indexed `GROUP BY`s rather than from a config constant,
 * which means the page tells the truth while the ingest is still running
 * instead of advertising a total that has not landed yet.
 *
 * Cached in-process: the counts change on the order of minutes as shards
 * complete, and every catalog page view would otherwise aggregate the whole
 * table.
 *
 * Counted as the catalog lists them: a row that is a piece of another trail
 * (`trail_parts`, #1002) is part of that trail's count, not one of its own.
 */

import { withEdgeCache } from '../../Support/edgeCache'

const CACHE_TTL_MS = 300_000

interface CoverageStats {
  total: number
  countries: Array<{ code: string, count: number }>
  /**
   * `lat`/`lng` is the middle of the region's trails, not of its borders:
   * what the Region list sorts by when it knows where the visitor is, so the
   * regions nearest them come first rather than the biggest.
   */
  states: Array<{ code: string, name: string, country: string, count: number, lat: number | null, lng: number | null }>
  sources: Array<{ source: string, count: number }>
}

let cache: { at: number, value: CoverageStats } | null = null
let inFlight: Promise<CoverageStats> | null = null

/** Three places is about 100 m — plenty for ordering regions by distance. */
function roundCoordinate(value: unknown): number | null {
  const number = Number(value)
  return value === null || value === undefined || !Number.isFinite(number) ? null : Math.round(number * 1000) / 1000
}

async function computeCoverageStats(): Promise<CoverageStats> {
  // Grouped by country as well as region: region codes are only unique
  // within a country, so `BE` alone is both Berlin and canton Bern.
  //
  // Country counts subtract folded pieces via two covering-index GROUP BYs
  // (`trails` by country minus `trail_parts` by country), matching
  // `TrailIndexAction.countListed` and avoiding 600k rowid probes.
  const [stateRows, countryAllRows, countryPartRows, sourceRows] = await Promise.all([
    db.sql`
      SELECT state AS code, state_name AS name, country, COUNT(*) AS count,
        AVG(latitude) AS lat, AVG(longitude) AS lng
      FROM trails
      WHERE state IS NOT NULL AND state != ''
        AND id NOT IN (SELECT trail_id FROM trail_parts)
      GROUP BY country, state, state_name
      ORDER BY count DESC
    `.execute() as Promise<Array<{ code: string, name: string, country: string, count: number, lat: number | null, lng: number | null }>>,
    db.sql`
      SELECT country AS code, COUNT(*) AS count
      FROM trails
      WHERE country IS NOT NULL AND country != ''
      GROUP BY country
    `.execute() as Promise<Array<{ code: string, count: number }>>,
    db.sql`
      SELECT country AS code, COUNT(*) AS count
      FROM trail_parts
      WHERE country IS NOT NULL AND country != ''
      GROUP BY country
    `.execute() as Promise<Array<{ code: string, count: number }>>,
    db.sql`
      SELECT source, COUNT(*) AS count
      FROM trails
      WHERE id NOT IN (SELECT trail_id FROM trail_parts)
      GROUP BY source
      ORDER BY count DESC
    `.execute() as Promise<Array<{ source: string, count: number }>>,
  ])

  const foldedByCountry = new Map((countryPartRows ?? []).map(row => [row.code, Number(row.count) || 0]))
  const countries = (countryAllRows ?? [])
    .map(row => ({
      code: row.code,
      count: Math.max(0, (Number(row.count) || 0) - (foldedByCountry.get(row.code) ?? 0)),
    }))
    .filter(row => row.count > 0)
    .sort((a, b) => b.count - a.count)

  const states = (stateRows ?? []).map(row => ({
    code: row.code,
    name: row.name || row.code,
    country: row.country || 'US',
    count: Number(row.count),
    lat: roundCoordinate(row.lat),
    lng: roundCoordinate(row.lng),
  }))

  const value: CoverageStats = {
    total: states.reduce((sum, row) => sum + row.count, 0),
    countries,
    states,
    sources: (sourceRows ?? []).map(row => ({ source: row.source, count: Number(row.count) })),
  }

  cache = { at: Date.now(), value }
  return value
}

function refreshStats(): Promise<CoverageStats> {
  if (!inFlight) {
    inFlight = computeCoverageStats().finally(() => {
      inFlight = null
    })
  }
  return inFlight
}

export default new Action({
  name: 'Trail Stats',
  description: 'Trail catalog coverage by state and source',
  method: 'GET',

  async handle(request) {
    try {
      if (cache) {
        // Fresh hit or stale-while-revalidate: serve immediately and coalesce
        // at most one background refresh so concurrent requests never stampede
        // three full-table GROUP BY scans.
        if (Date.now() - cache.at >= CACHE_TTL_MS)
          refreshStats().catch(() => {})
        return withEdgeCache(request, response.json({ success: true, ...cache.value }), 'reference')
      }

      const value = await refreshStats()
      return withEdgeCache(request, response.json({ success: true, ...value }), 'reference')
    }
    catch (error) {
      console.error('[trails] stats failed:', error)
      return response.json({ success: false, total: 0, countries: [], states: [], sources: [] }, 500)
    }
  },
})
