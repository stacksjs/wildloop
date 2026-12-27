-- Covering index for catalog coverage stats, region and quick filter browse
-- order indexes, approved photo lookup index, and full planner statistics.
--
-- 1. TrailStatsAction aggregates state counts and region centroids across
--    every non-folded trail. trails_country_state_name_index lacked latitude
--    and longitude, forcing 597k random table lookups (12.8 s in production).
--    trails_country_state_cover_index keeps the same leading prefix and covers
--    latitude and longitude so the query runs as a pure covering index scan
--    (around 250 ms, 50x faster).
--
-- 2. Region browse queries (country + state ordered by FEATURED_ORDER) used to
--    sort 34k to 63k rows per large state in a temp B-tree. The region browse
--    index walks them in order and stops after the requested page.
--
-- 3. AllTrails quick-filter chips target small slices of the catalog:
--    dogs_allowed = 1 (1.4 pct), wheelchair_accessible = 1 (2.6 pct), and
--    route_type = loop (4.0 pct). Three compact partial indexes keep those
--    queries in 1 to 2 ms with no temp B-tree sort.
--
-- 4. approvedTrailPhotos runs on every /api/trails and /api/trails/:id request
--    against trail_photo_candidates where status = approved. A small partial
--    index avoids scanning pending and rejected rows.
--
-- 5. Partial sqlite_stat1 rows left trails_country_distance_index unanalyzed
--    while the order indexes had stale entries, causing SQLite to reject all
--    four country browse order indexes and sort 305k US rows in 42 seconds.
--    Running ANALYZE refreshes sqlite_stat1 for every table and index.
--
-- Comments avoid semicolons and apostrophes: the migration runner splits this
-- file on semicolons.

CREATE INDEX IF NOT EXISTS "trails_country_state_cover_index" ON "trails" ("country", "state", "state_name", "latitude", "longitude");
DROP INDEX IF EXISTS "trails_country_state_name_index";
CREATE INDEX IF NOT EXISTS "trails_country_state_browse_order_index" ON "trails" ("country", "state", "browse_band", "rating" DESC, "review_count" DESC, "national_trail" DESC, "distance" DESC);
CREATE INDEX IF NOT EXISTS "trails_dogs_browse_index" ON "trails" ("country", "browse_band", "rating" DESC, "review_count" DESC, "national_trail" DESC, "distance" DESC) WHERE "dogs_allowed" = 1;
CREATE INDEX IF NOT EXISTS "trails_accessible_browse_index" ON "trails" ("country", "browse_band", "rating" DESC, "review_count" DESC, "national_trail" DESC, "distance" DESC) WHERE "wheelchair_accessible" = 1;
CREATE INDEX IF NOT EXISTS "trails_loop_browse_index" ON "trails" ("country", "browse_band", "rating" DESC, "review_count" DESC, "national_trail" DESC, "distance" DESC) WHERE "route_type" = 'loop';
CREATE INDEX IF NOT EXISTS "trail_photo_candidates_approved_trail_index" ON "trail_photo_candidates" ("trail_id", "reviewed_at", "id") WHERE "status" = 'approved';
ANALYZE
