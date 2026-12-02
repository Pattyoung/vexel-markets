ALTER TABLE vexel_live.credentials ADD COLUMN recovery_digests text[] NOT NULL DEFAULT '{}';
ALTER TABLE vexel_live.credentials ADD CONSTRAINT valid_recovery_digest_count
  CHECK (cardinality(recovery_digests)<=10 AND array_position(recovery_digests,NULL) IS NULL);
