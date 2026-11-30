-- M7-2 (D202): the pinned `instructions.md` is served from the store, so a change on disk stays unused until the
-- operator confirms it. Every version projectd has seen keeps its text; `meta` holds the pinned and the pending hash.
ALTER TABLE instruction_versions ADD COLUMN text TEXT;
