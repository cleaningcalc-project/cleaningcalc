-- Only server-configured owner registrations reserve a trial.
CREATE TABLE IF NOT EXISTS pending_signup_trials (
  company_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL UNIQUE,
  plan_id TEXT NOT NULL REFERENCES subscription_plans(id),
  days INTEGER NOT NULL CHECK (days BETWEEN 1 AND 365 AND typeof(days) = 'integer'),
  FOREIGN KEY(company_id,user_id) REFERENCES company_memberships(company_id,user_id) ON DELETE CASCADE
);
-- next statement
CREATE TRIGGER IF NOT EXISTS activate_verified_signup_trial
AFTER UPDATE OF email_verified_at ON users
WHEN OLD.email_verified_at IS NULL AND NEW.email_verified_at IS NOT NULL
 AND EXISTS (SELECT 1 FROM pending_signup_trials WHERE user_id = NEW.id)
BEGIN
  INSERT INTO company_subscriptions
    (id,company_id,plan_id,status,trial_started_at,trial_ends_at)
  SELECT lower(hex(randomblob(16))), t.company_id, t.plan_id, 'trialing',
         NEW.email_verified_at, NEW.email_verified_at + t.days * 86400
    FROM pending_signup_trials t
    JOIN company_memberships m ON m.company_id=t.company_id AND m.user_id=t.user_id
   WHERE t.user_id=NEW.id AND m.role='owner' AND m.is_active=1
  ON CONFLICT(company_id) DO NOTHING;
  DELETE FROM pending_signup_trials WHERE user_id=NEW.id;
END;
