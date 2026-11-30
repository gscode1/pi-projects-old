-- M8-1 (D216): the per-thread `wake_me` backoff. `wake_streak` counts the thread's consecutive timer wakes (01 P46);
-- a non-waiting report resets it. `wake_streak_since` is the wall ms of the first `wake_me` of the streak, for the
-- "waited N min" hint of T16.
ALTER TABLE threads ADD COLUMN wake_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN wake_streak_since INTEGER;
