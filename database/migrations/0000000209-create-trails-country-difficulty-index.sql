-- Covering index for country + difficulty filtering.
--
-- Filtering by difficulty (e.g. /api/trails?country=US&difficulty=hard)
-- previously took 29.8 s in production because countListed scanned all
-- 305k US rows in trails_country_distance_index with a table lookup per
-- row to check difficulty. This compact two-column index turns the
-- WHOLE_DIFFICULTY_SQL OR predicate into a MULTI-INDEX OR covering scan.
--
-- Comments avoid semicolons and apostrophes: the migration runner splits this
-- file on semicolons.

CREATE INDEX IF NOT EXISTS "trails_country_difficulty_index" ON "trails" ("country", "difficulty");
ANALYZE trails
