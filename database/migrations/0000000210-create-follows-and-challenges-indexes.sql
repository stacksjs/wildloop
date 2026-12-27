-- Reverse follower lookup index and user challenge indexes.
--
-- 1. follows has a unique index on (follower_id, following_id) but none led
--    by following_id, forcing a full scan on every follower count query.
--
-- 2. challenges had no index on challenger_id or challenged_id, forcing
--    ChallengeIndexAction to load the entire challenges table into memory.
--
-- Comments avoid semicolons and apostrophes: the migration runner splits this
-- file on semicolons.

CREATE INDEX IF NOT EXISTS "follows_following_id_index" ON "follows" ("following_id");
CREATE INDEX IF NOT EXISTS "challenges_challenger_created_index" ON "challenges" ("challenger_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "challenges_challenged_created_index" ON "challenges" ("challenged_id", "created_at" DESC);
ANALYZE follows;
ANALYZE challenges
