-- Bind an invited employee's email-verification token to the exact invitation used.
ALTER TABLE email_verification_tokens
  ADD COLUMN invitation_id TEXT REFERENCES invitations(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_email_verification_invitation
  ON email_verification_tokens(invitation_id);
