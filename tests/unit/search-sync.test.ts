import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { resolveSearchhqConfig } from '../../app/Support/searchhq'
import { parseCollectionSelection, syncSearchhqIndexes } from '../../app/Support/searchSync'

function createFixtureDb(): Database {
  const sqlite = new Database(':memory:')
  sqlite.exec(`
    CREATE TABLE search_places (
      id INTEGER PRIMARY KEY, kind TEXT, label TEXT, state TEXT, state_name TEXT, country TEXT, trail_count INTEGER
    );
    CREATE TABLE trails (
      id INTEGER PRIMARY KEY, name TEXT, location TEXT, state TEXT, state_name TEXT, country TEXT,
      managed_by TEXT, tags TEXT, allowed_uses TEXT, description TEXT, difficulty TEXT, route_type TEXT,
      source TEXT, distance REAL, elevation REAL, rating REAL, review_count INTEGER, browse_band INTEGER,
      dogs_allowed INTEGER, wheelchair_accessible INTEGER, national_trail INTEGER, latitude REAL, longitude REAL
    );
    CREATE TABLE trail_parts (trail_id INTEGER PRIMARY KEY, parent_id INTEGER, country TEXT);
    CREATE TABLE trail_totals (trail_id INTEGER PRIMARY KEY, distance REAL, elevation REAL, difficulty TEXT);
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, location TEXT, bio TEXT, avatar TEXT);
    CREATE TABLE activities (id INTEGER PRIMARY KEY, user_id INTEGER);
    CREATE TABLE follows (follower_id INTEGER, following_id INTEGER);
    CREATE TABLE territory_stats (user_id INTEGER PRIMARY KEY, total_territories_owned INTEGER, total_area_owned REAL);
    CREATE TABLE clubs (id INTEGER PRIMARY KEY, name TEXT, location TEXT, description TEXT, club_type TEXT, is_private INTEGER, creator_id INTEGER);
    CREATE TABLE club_members (id INTEGER PRIMARY KEY, club_id INTEGER, user_id INTEGER);
    CREATE TABLE events (id INTEGER PRIMARY KEY, name TEXT, location TEXT, description TEXT, event_type TEXT, status TEXT, visibility TEXT, club_id INTEGER, host_id INTEGER, start_time TEXT);

    INSERT INTO search_places VALUES (1, 'place', 'Yosemite Valley, CA', 'CA', 'California', 'US', 42);
    INSERT INTO trails VALUES
      (10, 'Mist Trail', 'Yosemite Valley, CA', 'CA', 'California', 'US', 'NPS', 'waterfall,views', 'hiking,running', 'Classic hike', 'moderate', 'loop', 'nps', 3.1, 1000, 4.9, 120, 1, 0, 0, 0, 37.73, -119.55),
      (11, 'Mist Trail (piece)', 'Yosemite Valley, CA', 'CA', 'California', 'US', 'NPS', '', 'hiking', '', 'easy', 'out-and-back', 'osm', 1.0, 200, 0, 0, 2, 0, 0, 0, 37.73, -119.55);
    INSERT INTO trail_parts VALUES (11, 10, 'US');
    INSERT INTO trail_totals VALUES (10, 6.4, 1950, 'hard');
    INSERT INTO users VALUES (5, 'Marta Keller', 'Boulder, CO', 'Trail runner', NULL);
    INSERT INTO activities VALUES (1, 5), (2, 5);
    INSERT INTO follows VALUES (9, 5);
    INSERT INTO territory_stats VALUES (5, 3, 12.5);
    INSERT INTO clubs VALUES (2, 'Dawn Patrol', 'San Diego, CA', 'Early runs', 'Running', 0, 5);
    INSERT INTO club_members VALUES (1, 2, 5);
    INSERT INTO events VALUES (9, 'Sunrise Backyard', 'San Diego, CA', 'Hourly loops', 'backyard', 'scheduled', 'public', 2, 5, '2026-11-02T09:00:00.000Z');
  `)
  return sqlite
}

describe('parseCollectionSelection', () => {
  it('normalizes places alias and deduplicates collections', () => {
    expect(parseCollectionSelection('places,trails,places,unknown')).toEqual(['search_places', 'trails'])
    expect(parseCollectionSelection('')).toEqual(['search_places', 'trails', 'athletes', 'clubs', 'events'])
  })
})

describe('syncSearchhqIndexes', () => {
  it('streams all five collections into SearchHQ, skips folded trail_parts, enriches trail_totals, pushes synonyms and swaps aliases', async () => {
    const sqlite = createFixtureDb()
    const run = async (sql: string, params: unknown[] = []) => sqlite.query(sql).all(...(params as any[]))

    const created: string[] = []
    const uploaded: Record<string, Array<Record<string, unknown>>> = {}
    const synonymSets: string[] = []
    const aliases: Record<string, string> = {}

    const fakeFetch = (async (input: any, init: any) => {
      const url = new URL(String(input))
      const method = String(init?.method ?? 'GET')
      const body = String(init?.body ?? '')

      if (method === 'PUT' && url.pathname.startsWith('/v1/collections/')) {
        created.push(url.pathname.slice('/v1/collections/'.length))
        return Response.json({ ok: true })
      }
      if (method === 'POST' && url.pathname.endsWith('/documents')) {
        const col = url.pathname.split('/')[3]
        const docs = body.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
        uploaded[col] = [...(uploaded[col] ?? []), ...docs]
        return Response.json({ put: docs.length, failed: 0, refused: 0 })
      }
      if (method === 'PUT' && url.pathname.startsWith('/synonym_sets/')) {
        synonymSets.push(url.pathname.slice('/synonym_sets/'.length))
        return Response.json({ ok: true })
      }
      if (method === 'PATCH' && url.pathname.startsWith('/collections/'))
        return Response.json({ ok: true })
      if (method === 'PUT' && url.pathname.startsWith('/v1/aliases/')) {
        const alias = url.pathname.slice('/v1/aliases/'.length)
        aliases[alias] = JSON.parse(body).collection
        return Response.json({ alias, collection: aliases[alias] })
      }
      return Response.json({ ok: true })
    }) as typeof fetch

    const cfg = resolveSearchhqConfig({ SEARCHHQ_KEY: 'shq_test_key' })
    const report = await syncSearchhqIndexes(run, {
      swap: true,
      stamp: '20261226',
    }, { config: cfg, fetch: fakeFetch, log: () => {} })

    expect(report.configured).toBe(true)
    expect(created).toEqual([
      'search_places_20261226',
      'trails_20261226',
      'athletes_20261226',
      'clubs_20261226',
      'events_20261226',
    ])

    // Folded piece #11 is skipped; trail #10 carries whole-trail totals.
    expect(uploaded.trails_20261226).toHaveLength(1)
    expect(uploaded.trails_20261226[0]).toMatchObject({
      id: '10',
      name: 'Mist Trail',
      whole_distance: 6.4,
      whole_elevation: 1950,
      whole_difficulty: 'hard',
      coords: [37.73, -119.55],
    })

    expect(uploaded.athletes_20261226[0]).toMatchObject({
      id: '5',
      name: 'Marta Keller',
      activity_count: 2,
      follower_count: 1,
      territories_owned: 3,
    })

    expect(uploaded.clubs_20261226[0]).toMatchObject({ id: '2', name: 'Dawn Patrol', member_count: 1 })
    expect(uploaded.events_20261226[0]).toMatchObject({ id: '9', name: 'Sunrise Backyard', event_type: 'backyard' })
    expect(synonymSets).toEqual(['trails', 'events'])
    expect(aliases).toEqual({
      search_places: 'search_places_20261226',
      trails: 'trails_20261226',
      athletes: 'athletes_20261226',
      clubs: 'clubs_20261226',
      events: 'events_20261226',
    })
  })
})
