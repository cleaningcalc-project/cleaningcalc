CREATE TABLE IF NOT EXISTS quote_responses (
  link_id TEXT PRIMARY KEY NOT NULL REFERENCES public_quote_links(id) ON DELETE CASCADE,
  decision TEXT NOT NULL CHECK(decision IN ('interested','changes')),
  responded_at INTEGER NOT NULL DEFAULT (unixepoch())
);
