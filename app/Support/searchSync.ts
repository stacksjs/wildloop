/**
 * Bounded-memory keyset-paginated sync from Wildloop's SQLite database into
 * SearchHQ (`zig-search`).
 *
 * Never loads whole tables into RAM: every collection streams in keyset
 * batches (`WHERE id > lastId ORDER BY id ASC LIMIT batchSize`) and upserts via
 * NDJSON. Supports zero-downtime blue/green rebuilds (`swap: true`) by building
 * `<collection>_<stamp>`, attaching synonyms, and atomically moving the alias.
 */

import type { SearchhqCollectionKey, SearchhqDeps } from './searchhq'
import {
  collectionName,
  ensureCollection,
  pushSynonyms,
  resolveSearchhqConfig,
  swapCollectionAlias,
  toAthleteSearchDoc,
  toClubSearchDoc,
  toEventSearchDoc,
  toPlaceSearchDoc,
  toTrailSearchDoc,
  upsertDocuments,
  WILDLOOP_EVENT_SYNONYMS,
  WILDLOOP_TRAIL_SYNONYMS,
} from './searchhq'

export type SyncQueryRunner = (sql: string, params?: unknown[]) => Promise<any[]>

export const ALL_SYNC_COLLECTIONS: readonly SearchhqCollectionKey[] = [
  'search_places',
  'trails',
  'athletes',
  'clubs',
  'events',
] as const

export interface SearchSyncOptions {
  collections?: SearchhqCollectionKey[]
  batchSize?: number
  swap?: boolean
  synonyms?: boolean
  dryRun?: boolean
  /** Optional cap on documents per collection (useful for smoke tests). */
  limit?: number
  /** Timestamp suffix for `--swap` physical collection names. */
  stamp?: string
}

export interface CollectionSyncReport {
  collection: SearchhqCollectionKey
  target: string
  scanned: number
  indexed: number
  failed: number
  swapped: boolean
  synonymsPushed: boolean
}

export interface SearchSyncReport {
  configured: boolean
  dryRun: boolean
  collections: CollectionSyncReport[]
}

export function parseCollectionSelection(raw?: string | null): SearchhqCollectionKey[] {
  if (!raw || !raw.trim())
    return [...ALL_SYNC_COLLECTIONS]
  const allowed = new Set<string>(ALL_SYNC_COLLECTIONS)
  const selected: SearchhqCollectionKey[] = []
  for (const part of raw.split(',')) {
    const normalized = part.trim().toLowerCase()
    const key = normalized === 'places' ? 'search_places' : normalized
    if (allowed.has(key) && !selected.includes(key as SearchhqCollectionKey))
      selected.push(key as SearchhqCollectionKey)
  }
  return selected.length ? selected : [...ALL_SYNC_COLLECTIONS]
}

function defaultStamp(): string {
  return new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
}

async function fetchBatch(
  run: SyncQueryRunner,
  collection: SearchhqCollectionKey,
  afterId: number,
  limit: number,
): Promise<Array<{ id: number, doc: Record<string, unknown> }>> {
  switch (collection) {
    case 'search_places': {
      const rows = await run(
        `SELECT id, kind, label, state, state_name, country, trail_count
         FROM search_places
         WHERE id > ?
         ORDER BY id ASC
         LIMIT ?`,
        [afterId, limit],
      ).catch(() => [])
      return rows.map((row: any) => ({ id: Number(row.id), doc: toPlaceSearchDoc(row) }))
    }

    case 'trails': {
      // Exclude folded fragment rows (`trail_parts`) and include whole-trail
      // aggregate metrics (`trail_totals`) when present.
      const rows = await run(
        `SELECT t.id, t.name, t.location, t.state, t.state_name, t.country, t.managed_by,
                t.tags, t.allowed_uses, t.description, t.difficulty, t.route_type, t.source,
                t.distance, t.elevation, t.rating, t.review_count, t.browse_band,
                t.dogs_allowed, t.wheelchair_accessible, t.national_trail,
                t.latitude, t.longitude,
                tt.distance AS whole_distance, tt.elevation AS whole_elevation, tt.difficulty AS whole_difficulty
         FROM trails t
         LEFT JOIN trail_totals tt ON tt.trail_id = t.id
         WHERE t.id > ?
           AND NOT EXISTS (SELECT 1 FROM trail_parts tp WHERE tp.trail_id = t.id)
         ORDER BY t.id ASC
         LIMIT ?`,
        [afterId, limit],
      ).catch(async () => {
        // Fallback when trail_parts/trail_totals tables aren't present in minimal DBs.
        return await run(
          `SELECT id, name, location, state, state_name, country, managed_by,
                  tags, allowed_uses, description, difficulty, route_type, source,
                  distance, elevation, rating, review_count,
                  dogs_allowed, wheelchair_accessible, national_trail,
                  latitude, longitude
           FROM trails
           WHERE id > ?
           ORDER BY id ASC
           LIMIT ?`,
          [afterId, limit],
        ).catch(() => [])
      })
      return rows.map((row: any) => ({
        id: Number(row.id),
        doc: toTrailSearchDoc(
          row,
          row.whole_distance != null || row.whole_elevation != null || row.whole_difficulty != null
            ? { distance: Number(row.whole_distance ?? row.distance), elevation: Number(row.whole_elevation ?? row.elevation), difficulty: row.whole_difficulty ?? row.difficulty }
            : null,
        ),
      }))
    }

    case 'athletes': {
      const rows = await run(
        `SELECT u.id, u.name, u.location, u.bio, u.avatar,
                (SELECT COUNT(*) FROM activities a WHERE a.user_id = u.id) AS activity_count,
                (SELECT COUNT(*) FROM follows f WHERE f.following_id = u.id) AS follower_count,
                COALESCE(ts.total_territories_owned, 0) AS territories_owned,
                COALESCE(ts.total_area_owned, 0) AS total_area_owned
         FROM users u
         LEFT JOIN territory_stats ts ON ts.user_id = u.id
         WHERE u.id > ?
         ORDER BY u.id ASC
         LIMIT ?`,
        [afterId, limit],
      ).catch(async () => {
        return await run(
          `SELECT id, name, location, bio, avatar FROM users WHERE id > ? ORDER BY id ASC LIMIT ?`,
          [afterId, limit],
        ).catch(() => [])
      })
      return rows.map((row: any) => ({ id: Number(row.id), doc: toAthleteSearchDoc(row) }))
    }

    case 'clubs': {
      const rows = await run(
        `SELECT c.id, c.name, c.location, c.description, c.club_type, c.is_private, c.creator_id,
                (SELECT COUNT(*) FROM club_members m WHERE m.club_id = c.id) AS member_count
         FROM clubs c
         WHERE c.id > ?
         ORDER BY c.id ASC
         LIMIT ?`,
        [afterId, limit],
      ).catch(async () => {
        return await run(
          `SELECT id, name, location, description, club_type, is_private, creator_id FROM clubs WHERE id > ? ORDER BY id ASC LIMIT ?`,
          [afterId, limit],
        ).catch(() => [])
      })
      return rows.map((row: any) => ({ id: Number(row.id), doc: toClubSearchDoc(row) }))
    }

    case 'events': {
      const rows = await run(
        `SELECT id, name, location, description, event_type, status, visibility, club_id, host_id, start_time
         FROM events
         WHERE id > ?
         ORDER BY id ASC
         LIMIT ?`,
        [afterId, limit],
      ).catch(() => [])
      return rows.map((row: any) => ({ id: Number(row.id), doc: toEventSearchDoc(row) }))
    }
  }
}

export async function syncSearchhqIndexes(
  run: SyncQueryRunner,
  options: SearchSyncOptions = {},
  deps: SearchhqDeps = {},
): Promise<SearchSyncReport> {
  const cfg = deps.config ?? resolveSearchhqConfig()
  const writeLog = deps.log ?? ((line: string) => console.log(line))
  const collections = options.collections?.length ? options.collections : [...ALL_SYNC_COLLECTIONS]
  const batchSize = Math.max(50, Math.min(options.batchSize ?? 500, 2000))
  const dryRun = Boolean(options.dryRun)
  const swap = Boolean(options.swap)
  const pushSyns = options.synonyms !== false
  const stamp = options.stamp ?? defaultStamp()

  if (!cfg.enabled && !dryRun) {
    return { configured: false, dryRun, collections: [] }
  }

  const reports: CollectionSyncReport[] = []

  for (const key of collections) {
    const logicalName = collectionName(key, cfg)
    const targetName = swap ? `${logicalName}_${stamp}` : logicalName
    let scanned = 0
    let indexed = 0
    let failed = 0
    let swapped = false
    let synonymsPushed = false

    if (!dryRun)
      await ensureCollection(key, { physicalName: targetName }, deps)

    let lastId = 0
    const cap = options.limit && options.limit > 0 ? options.limit : Number.POSITIVE_INFINITY

    while (scanned < cap) {
      const take = Math.min(batchSize, cap - scanned)
      const batch = await fetchBatch(run, key, lastId, take)
      if (batch.length === 0)
        break

      lastId = batch[batch.length - 1].id
      scanned += batch.length

      if (!dryRun) {
        const res = await upsertDocuments(targetName, batch.map(entry => entry.doc), deps)
        indexed += res.put
        failed += res.failed + res.refused
      }

      if (batch.length < take)
        break
    }

    if (!dryRun && pushSyns) {
      const items = key === 'trails'
        ? WILDLOOP_TRAIL_SYNONYMS
        : key === 'events'
          ? WILDLOOP_EVENT_SYNONYMS
          : []
      if (items.length > 0) {
        await pushSynonyms(key, items, { physicalName: targetName }, deps)
        synonymsPushed = true
      }
    }

    if (!dryRun && swap) {
      await swapCollectionAlias(logicalName, targetName, deps)
      swapped = true
    }

    writeLog(
      `[search:sync] ${key} -> ${targetName}: scanned=${scanned} indexed=${indexed} failed=${failed}`
      + `${synonymsPushed ? ' synonyms=ok' : ''}${swapped ? ` alias=${logicalName}` : ''}${dryRun ? ' (dry-run)' : ''}`,
    )

    reports.push({
      collection: key,
      target: targetName,
      scanned,
      indexed,
      failed,
      swapped,
      synonymsPushed,
    })
  }

  return { configured: cfg.enabled, dryRun, collections: reports }
}
