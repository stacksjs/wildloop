-- Country-scoped difficulty index on trail_totals.
--
-- trail_totals already carries country, yet WHOLE_DIFFICULTY_SQL queried
-- trail_totals_difficulty_index across all countries, forcing 65k cross-country
-- rowid probes into trails when counting difficulty=easy/moderate/hard for a
-- single country (5.05 s for US easy, 1.30 s for US hard).
--
-- Comments avoid semicolons and apostrophes: the migration runner splits this
-- file on semicolons.

CREATE INDEX IF NOT EXISTS "trail_totals_country_difficulty_index" ON "trail_totals" ("country", "difficulty");
ANALYZE trail_totals
