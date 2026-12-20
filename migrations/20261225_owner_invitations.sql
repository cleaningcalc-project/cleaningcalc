-- Issued only by the pilot operator. No raw signup links in the database.
CREATE TABLE IF NOT EXISTS owner_invitations (
  email TEXT PRIMARY KEY NOT NULL COLLATE NOCASE,
  token_hash TEXT NOT NULL UNIQUE,
  issued_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  used_at INTEGER,
  CHECK (expires_at > issued_at),
  CHECK (revoked_at IS NULL OR used_at IS NULL)
);
