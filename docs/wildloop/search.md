# Search (SearchHQ / zig-search)

Wildloop's search across **places, trails, athletes, clubs and events** is
powered by [SearchHQ](https://searchhq.org) (hosted `zig-search`), with
automatic fallback to SQLite/FTS5 whenever SearchHQ is unconfigured, warming
up, or temporarily unreachable.

## Connecting SearchHQ

Connect any environment with one command:

```bash
./buddy hq:connect searchhq
```

For production, write the keys into `.env.production`:

```bash
./buddy hq:connect searchhq --env production
```

That writes `SEARCHHQ_KEY` (ingest + search), `SEARCHHQ_READ_KEY` (read-only
search + usage) and `SEARCHHQ_PROJECT_ID`. With those set, `config/search-engine.ts`
and `app/Support/searchhq.ts` talk directly to `https://pool.searchhq.org`
(override with `SEARCHHQ_POOL_URL` or a self-hosted `ZIG_SEARCH_URL`).

## Indexing & zero-downtime rebuilds

Provision all five collections (with English stemming on trails, clubs and
events, plus outdoor/trail synonyms) and stream documents in bounded keyset
batches:

```bash
# Check connection, latency and per-collection document counts
./buddy search:sync --status

# Sync all collections
./buddy search:sync

# Zero-downtime blue/green rebuild using atomic aliases
./buddy search:sync --swap --batch=1000

# Sync specific collections only
./buddy search:sync --only=places,athletes,clubs,events
```

Completed syncs report to SearchHQ's `POST /api/v1/indexes/sync` audit endpoint
automatically. Nightly sync is scheduled in `app/Scheduler.ts` at `11:10 UTC`,
and live writes (`ClubStoreAction`, `ClubDestroyAction`, `EventStoreAction`,
`EventStatusAction`, `ProfileUpdateAction`, `TrailReviewStoreAction`,
`TrailReviewDestroyAction`) push incremental updates asynchronously without
blocking user requests.

## Collections

| Collection | Stemming | Highlights |
|---|---|---|
| `trails` | English (`en`) | Excludes folded `trail_parts`, includes whole-trail `trail_totals`, geo `coords`, difficulty/route-type/country facets, and outdoor synonyms (`mt`/`mount`, `pk`/`peak`, `falls`/`waterfall`, `dog`/`pet`, `mtb`/`cycling`, …) |
| `search_places` | none | Regions and places ranked by `trail_count` |
| `athletes` | none | Typo-tolerant athlete search; blocked users filtered per viewer |
| `clubs` | English (`en`) | Typo-tolerant club search; private clubs visible only to members |
| `events` | English (`en`) | Event type/status/club filter pushdown, event synonyms, visibility preserved |

## Endpoints

- `GET /api/search?q=<query>&type=all|places|trails|athletes|clubs|events&limit=6` —
  unified SearchHQ multi-collection endpoint used by `/search` (one round trip
  instead of five).
- `GET /api/search/suggest?q=<query>` — typo-tolerant autocomplete for places,
  regions and trails.
- `GET /api/trails?q=<query>` — trail catalog search with SearchHQ filter,
  geo-box, sort and facet pushdown.
- `GET /api/users/search?q=<query>`, `GET /api/clubs?q=<query>`,
  `GET /api/events?q=<query>` — typo-tolerant SearchHQ-backed directory search.

## Resilience

Every interactive SearchHQ read uses a short timeout (`SEARCHHQ_TIMEOUT_MS`,
default `800ms`), singleflight request coalescing with a 30s LRU cache, and a
3-failure circuit breaker with a 30s cooldown. If SearchHQ is unconfigured or
temporarily down, every endpoint falls back transparently to SQLite/FTS5 so
search never breaks. Admin overview (`/api/admin/overview`) surfaces live
SearchHQ health.
