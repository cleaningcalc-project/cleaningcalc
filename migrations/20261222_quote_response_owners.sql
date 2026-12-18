CREATE TABLE IF NOT EXISTS quote_response_owners (
  link_id TEXT PRIMARY KEY NOT NULL REFERENCES quote_responses(link_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision TEXT NOT NULL,
  finished INTEGER NOT NULL DEFAULT 0 CHECK(finished IN (0,1))
);
