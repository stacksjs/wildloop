-- Composite elevation indexes for country-scoped elevation filter queries
-- (`minElevation` / `maxElevation`) so SQLite avoids full `trail_totals` scans
-- and full-table `trails` probes on `country = ? AND elevation >= ?`.
CREATE INDEX IF NOT EXISTS "trails_country_elevation_index" ON "trails" ("country", "elevation");
CREATE INDEX IF NOT EXISTS "trail_totals_country_elevation_index" ON "trail_totals" ("country", "elevation");
ANALYZE trails;
ANALYZE trail_totals;
