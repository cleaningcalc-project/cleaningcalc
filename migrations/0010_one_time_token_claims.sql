-- Unique per-request claim markers prevent concurrent reuse of one-time tokens.
ALTER TABLE password_reset_tokens ADD COLUMN claim_nonce TEXT;
ALTER TABLE invitations ADD COLUMN claim_nonce TEXT;
