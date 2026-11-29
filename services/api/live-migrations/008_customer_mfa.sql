ALTER TABLE vexel_live.credentials ADD COLUMN mfa_secret text, ADD COLUMN mfa_pending text,
  ADD COLUMN mfa_pending_until timestamptz, ADD COLUMN last_mfa_step bigint;
