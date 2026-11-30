-- D273: an operator request stays open until the coordinator settles it. An `operator_message` becomes a request when
-- a `thread_start` is accepted in the run that delivered it; the thread carries `request_event_id`. `card_id` is the
-- open card that stands for a request nobody here can finish ("blocked"); `settled_msg_id` is the outcome post.
-- `request_items` are the operator's stated outcomes, in their words; a reply(outcome) marks each one.
CREATE TABLE requests (event_id TEXT PRIMARY KEY REFERENCES events(id),
  status TEXT NOT NULL CHECK (status IN ('open','done')),
  card_id TEXT REFERENCES decisions(id), settled_msg_id TEXT REFERENCES messages(id),
  created_at INTEGER NOT NULL, settled_at INTEGER) STRICT;
CREATE INDEX requests_open ON requests(created_at) WHERE status = 'open';
CREATE TABLE request_items (request_event_id TEXT NOT NULL REFERENCES requests(event_id), n INTEGER NOT NULL,
  text TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('open','done','not_done','dropped')), note TEXT,
  -- D274: `cited` is the URL, ID or sha the coordinator names for an external write; `evidence` says how far projectd
  -- vouches for it: observed (its own ls-remote saw the branch at the sha) or cited (the coordinator's word).
  cited TEXT, evidence TEXT CHECK (evidence IN ('observed','cited')),
  updated_at INTEGER NOT NULL, PRIMARY KEY (request_event_id, n)) STRICT;
ALTER TABLE threads ADD COLUMN request_event_id TEXT REFERENCES requests(event_id);
