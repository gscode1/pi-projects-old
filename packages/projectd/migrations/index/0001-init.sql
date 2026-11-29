-- index.db (separate file, shared by pp and every projectd)
CREATE TABLE projects (id TEXT PRIMARY KEY, root TEXT NOT NULL UNIQUE, state_dir TEXT NOT NULL,
  vcs TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE paths (path TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  kind TEXT NOT NULL CHECK (kind IN ('root','worktree')), thread_id TEXT) STRICT;
