import type { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import Trail from '../../app/Models/Trail'
import { FEATURED_ORDER } from '../../app/Support/catalogOrder'
import { NOT_FOLDED_SQL } from '../../app/Support/trailFragments'
import {
  COUNT_WHOLE_DIFFICULTY_BY_COUNTRY_SQL,
  WHOLE_AT_LEAST_BY_COUNTRY_SQL,
  WHOLE_AT_LEAST_ORDER_SQL,
  WHOLE_AT_MOST_BY_COUNTRY_SQL,
  WHOLE_AT_MOST_ORDER_SQL,
  WHOLE_DIFFICULTY_BY_COUNTRY_SQL,
  WHOLE_DIFFICULTY_ORDER_SQL,
} from '../../app/Support/wholeTrail'
import qbConfig from '../../config/query-builder'
import { trailCatalogDatabase } from '../fixtures/trailCatalogDatabase'

/**
 * Query-plan invariants for migration 0000000208:
 * - TrailStatsAction state aggregation runs as a covering index scan
 * - Region browse (country + state) walks its index with no TEMP B-TREE
 * - AllTrails quick filters (dog-friendly, accessible, loops) walk their compact
 *   partial indexes with no TEMP B-TREE
 * - Approved trail photo lookups hit the approved partial index
 * - SQLite bootstrap pragmas configure WAL, FK enforcement, 32 MB cache, and
 *   in-memory temp storage
 */

const ROWS = 20_000
const US_STATES = ['CA', 'CO', 'OR', 'WA', 'UT', 'NY', 'NC', 'VA', 'MT', 'AZ']
const DE_STATES = ['DE-BY', 'DE-BW', 'DE-NW', 'DE-NI', 'DE-HE']

let db: Database

beforeAll(() => {
  db = trailCatalogDatabase()
  const insert = db.prepare(`INSERT INTO trails
    (id, name, location, distance, elevation, difficulty, rating, review_count, national_trail, latitude, longitude, geometry, uuid, source, source_id, country, state, state_name, dogs_allowed, wheelchair_accessible, route_type)
    VALUES (?, ?, 'Somewhere', ?, ?, ?, 0, 0, ?, ?, ?, '[[0,0],[0.001,0.001]]', ?, 'osm', ?, ?, ?, ?, ?, ?, ?)`)
  const part = db.prepare(`INSERT INTO trail_parts (trail_id, part_of, country, folded_at) VALUES (?, ?, ?, 'then')`)
  const total = db.prepare(`INSERT INTO trail_totals (trail_id, country, latitude, longitude, distance, elevation, pieces, difficulty, computed_at) VALUES (?, ?, ?, ?, ?, ?, 2, ?, 'then')`)
  const photo = db.prepare(`INSERT INTO trail_photo_candidates
    (trail_id, file_title, url, page_url, credit, license, license_url, status, priority, reviewed_at)
    VALUES (?, ?, 'https://example.com/a.jpg', 'https://example.com/a', 'Alice', 'CC BY 4.0', 'https://example.com/lic', ?, 1, '2026-01-01T00:00:00Z')`)

  db.transaction(() => {
    for (let id = 1; id <= ROWS; id++) {
      const country = id % 5 === 0 ? 'DE' : 'US'
      const state = country === 'US' ? US_STATES[id % US_STATES.length]! : DE_STATES[id % DE_STATES.length]!
      const miles = ((id * 7919) % 4000) / 100
      const elevation = (id * 173) % 3500
      const difficulty = id % 31 === 0 ? 'hard' : id % 11 === 0 ? 'moderate' : 'easy'
      const dogs = id % 70 === 0 ? 1 : 0
      const accessible = id % 40 === 0 ? 1 : 0
      const routeType = id % 25 === 0 ? 'loop' : 'out-and-back'
      insert.run(
        id,
        `Trail ${id}`,
        miles,
        elevation,
        difficulty,
        id % 500 === 0 ? 1 : 0,
        39 + (id % 100) / 100,
        -105 + (id % 77) / 100,
        `uuid-${id}`,
        `way/${id}`,
        country,
        state,
        state,
        dogs,
        accessible,
        routeType,
      )
      if (id % 4 === 0)
        part.run(id, id - 1, country)
      else if (id % 13 === 0) {
        // Folded whole trails: mix of upgraded grade, unchanged grade, and ungraded (NULL).
        const wholeDiff = id % 39 === 0 ? null : id % 26 === 0 ? 'hard' : 'moderate'
        total.run(id, country, 39 + (id % 100) / 100, -105 + (id % 77) / 100, miles + 3.5, elevation + 600, wholeDiff)
      }
      if (id <= 400)
        photo.run(id, `File:${id}.jpg`, id % 10 === 0 ? 'approved' : 'pending')
    }
  })()
  db.run('ANALYZE')
})

afterAll(() => db?.close())

const plan = (sql: string, params: unknown[] = []): string =>
  (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as any[])) as any[]).map(row => row.detail).join(' | ')

function featuredQuery(modify: (q: any) => any): { sql: string, params: unknown[] } {
  let query: any = modify((Trail as any).query().whereRaw(NOT_FOLDED_SQL))
  for (const [column, direction] of FEATURED_ORDER)
    query = query.orderBy(column, direction)
  return query.limit(60).offset(0).toSql()
}

describe('migration 0000000208 performance indexes', () => {
  it('covers TrailStatsAction state aggregation with zero table lookups', () => {
    const detail = plan(`
      SELECT state AS code, state_name AS name, country, COUNT(*) AS count,
        AVG(latitude) AS lat, AVG(longitude) AS lng
      FROM trails
      WHERE state IS NOT NULL AND state != ''
        AND id NOT IN (SELECT trail_id FROM trail_parts)
      GROUP BY country, state, state_name
      ORDER BY count DESC
    `)
    expect(detail).toContain('COVERING INDEX trails_country_state_cover_index')
    expect(db.query(`SELECT name FROM sqlite_master WHERE name = 'trails_country_state_name_index'`).get()).toBeNull()
  })

  it('covers TrailStatsAction country subtraction on both trails and trail_parts', () => {
    const trailsPlan = plan(`SELECT country AS code, COUNT(*) AS count FROM trails WHERE country IS NOT NULL AND country != '' GROUP BY country`)
    const partsPlan = plan(`SELECT country AS code, COUNT(*) AS count FROM trail_parts WHERE country IS NOT NULL AND country != '' GROUP BY country`)
    expect(trailsPlan).toContain('COVERING INDEX')
    expect(partsPlan).toContain('COVERING INDEX trail_parts_country_index')
  })

  it('walks the region browse index for country + state with no TEMP B-TREE', () => {
    const { sql, params } = featuredQuery(q => q.where('country', 'US').where('state', 'CA'))
    const detail = plan(sql, params)
    expect(detail).toContain('trails_country_state_browse_order_index')
    expect(detail).not.toContain('TEMP B-TREE')
  })

  it('walks compact partial indexes for dog-friendly, accessible, and loop filters', () => {
    const dogs = featuredQuery(q => q.where('country', 'US').whereRaw('dogs_allowed = 1'))
    expect(plan(dogs.sql, dogs.params)).toContain('trails_dogs_browse_index')
    expect(plan(dogs.sql, dogs.params)).not.toContain('TEMP B-TREE')

    const accessible = featuredQuery(q => q.where('country', 'US').whereRaw('wheelchair_accessible = 1'))
    expect(plan(accessible.sql, accessible.params)).toContain('trails_accessible_browse_index')
    expect(plan(accessible.sql, accessible.params)).not.toContain('TEMP B-TREE')

    const loops = featuredQuery(q => q.where('country', 'US').whereRaw(`route_type = 'loop'`))
    expect(plan(loops.sql, loops.params)).toContain('trails_loop_browse_index')
    expect(plan(loops.sql, loops.params)).not.toContain('TEMP B-TREE')
  })

  it('uses covering index scans for WHOLE_DIFFICULTY_BY_COUNTRY_SQL count queries', () => {
    const detail = plan(`
      SELECT COUNT(*)
      FROM trails
      WHERE id NOT IN (SELECT trail_id FROM trail_parts)
        AND country = ?
        AND (id IN (SELECT trail_id FROM trail_totals WHERE trail_totals.country = ? AND trail_totals.difficulty = ?)
          OR (difficulty = ? AND id NOT IN (SELECT trail_id FROM trail_totals WHERE trail_totals.country = ? AND trail_totals.difficulty <> ?)))
    `, ['US', 'US', 'hard', 'hard', 'US', 'hard'])
    expect(detail).toContain('COVERING INDEX trails_country_difficulty_index')
    expect(detail).toContain('COVERING INDEX trail_totals_country_difficulty_index')
  })

  it('walks trails_country_browse_order_index with no TEMP B-TREE for ordered difficulty, distance, and elevation pages', () => {
    const diff = featuredQuery(q => q.where('country', 'US').whereRaw(WHOLE_DIFFICULTY_ORDER_SQL, 'easy'))
    const diffPlan = plan(diff.sql, diff.params)
    expect(diffPlan).toContain('trails_country_browse_order_index')
    expect(diffPlan).not.toContain('TEMP B-TREE')
    expect(diffPlan).not.toContain('MULTI-INDEX OR')

    const dist = featuredQuery(q => q.where('country', 'US').whereRaw(WHOLE_AT_LEAST_ORDER_SQL.distance, 5))
    const distPlan = plan(dist.sql, dist.params)
    expect(distPlan).toContain('trails_country_browse_order_index')
    expect(distPlan).not.toContain('TEMP B-TREE')

    const elev = featuredQuery(q => q.where('country', 'US').whereRaw(WHOLE_AT_LEAST_ORDER_SQL.elevation, 1000))
    const elevPlan = plan(elev.sql, elev.params)
    expect(elevPlan).toContain('trails_country_browse_order_index')
    expect(elevPlan).not.toContain('TEMP B-TREE')
  })

  it('keeps exact semantic parity between correlated-PK order predicates, country count predicates, and 3-term difficulty counts', () => {
    for (const grade of ['easy', 'moderate', 'hard']) {
      const legacy = db.query(`
        SELECT COUNT(*) AS n FROM trails
        WHERE ${NOT_FOLDED_SQL} AND country = ? AND ${WHOLE_DIFFICULTY_BY_COUNTRY_SQL}
      `).get('US', 'US', grade, grade, 'US', grade) as { n: number }
      const orderCount = db.query(`
        SELECT COUNT(*) AS n FROM trails
        WHERE ${NOT_FOLDED_SQL} AND country = ? AND ${WHOLE_DIFFICULTY_ORDER_SQL}
      `).get('US', grade) as { n: number }
      const fastCount = db.query(COUNT_WHOLE_DIFFICULTY_BY_COUNTRY_SQL).get(
        'US',
        grade,
        'US',
        grade,
        'US',
        grade,
        'US',
        'US',
        grade,
        'US',
        grade,
      ) as { n: number }
      expect(orderCount.n).toBe(legacy.n)
      expect(fastCount.n).toBe(legacy.n)
    }

    const minDistLegacy = db.query(`SELECT COUNT(*) AS n FROM trails WHERE ${NOT_FOLDED_SQL} AND country = ? AND ${WHOLE_AT_LEAST_BY_COUNTRY_SQL.distance}`).get('US', 5, 'US', 5) as { n: number }
    const minDistOrder = db.query(`SELECT COUNT(*) AS n FROM trails WHERE ${NOT_FOLDED_SQL} AND country = ? AND ${WHOLE_AT_LEAST_ORDER_SQL.distance}`).get('US', 5) as { n: number }
    expect(minDistOrder.n).toBe(minDistLegacy.n)

    const maxDistLegacy = db.query(`SELECT COUNT(*) AS n FROM trails WHERE ${NOT_FOLDED_SQL} AND country = ? AND ${WHOLE_AT_MOST_BY_COUNTRY_SQL.distance}`).get('US', 8, 'US', 8) as { n: number }
    const maxDistOrder = db.query(`SELECT COUNT(*) AS n FROM trails WHERE ${NOT_FOLDED_SQL} AND country = ? AND ${WHOLE_AT_MOST_ORDER_SQL.distance}`).get('US', 8) as { n: number }
    expect(maxDistOrder.n).toBe(maxDistLegacy.n)

    const minElevLegacy = db.query(`SELECT COUNT(*) AS n FROM trails WHERE ${NOT_FOLDED_SQL} AND country = ? AND ${WHOLE_AT_LEAST_BY_COUNTRY_SQL.elevation}`).get('US', 1000, 'US', 1000) as { n: number }
    const minElevOrder = db.query(`SELECT COUNT(*) AS n FROM trails WHERE ${NOT_FOLDED_SQL} AND country = ? AND ${WHOLE_AT_LEAST_ORDER_SQL.elevation}`).get('US', 1000) as { n: number }
    expect(minElevOrder.n).toBe(minElevLegacy.n)

    const maxElevLegacy = db.query(`SELECT COUNT(*) AS n FROM trails WHERE ${NOT_FOLDED_SQL} AND country = ? AND ${WHOLE_AT_MOST_BY_COUNTRY_SQL.elevation}`).get('US', 1500, 'US', 1500) as { n: number }
    const maxElevOrder = db.query(`SELECT COUNT(*) AS n FROM trails WHERE ${NOT_FOLDED_SQL} AND country = ? AND ${WHOLE_AT_MOST_ORDER_SQL.elevation}`).get('US', 1500) as { n: number }
    expect(maxElevOrder.n).toBe(maxElevLegacy.n)
  })

  it('uses migration 0000000212 elevation indexes for country-scoped elevation count queries', () => {
    const detail = plan(`
      SELECT COUNT(*) FROM trails
      WHERE ${NOT_FOLDED_SQL} AND country = ? AND ${WHOLE_AT_LEAST_BY_COUNTRY_SQL.elevation}
    `, ['US', 1000, 'US', 1000])
    expect(detail).toContain('trail_totals_country_elevation_index')
  })

  it('uses the approved partial index for approvedTrailPhotos', () => {
    const detail = plan(`
      SELECT trail_id, url, page_url, credit, license, license_url
      FROM trail_photo_candidates
      WHERE status = 'approved' AND trail_id IN (SELECT value FROM json_each(?))
      ORDER BY reviewed_at ASC, id ASC
    `, ['[10, 20, 30]'])
    expect(detail).toContain('trail_photo_candidates_approved_trail_index')
  })

  it('configures tuned SQLite bootstrap pragmas while preserving WAL and foreign keys', () => {
    const pragmas = qbConfig.sqlite?.pragmas ?? []
    expect(pragmas).toContain('PRAGMA journal_mode = WAL')
    expect(pragmas).toContain('PRAGMA foreign_keys = ON')
    expect(pragmas).toContain('PRAGMA synchronous = NORMAL')
    expect(pragmas).toContain('PRAGMA cache_size = -32768')
    expect(pragmas).toContain('PRAGMA temp_store = MEMORY')
  })
})
