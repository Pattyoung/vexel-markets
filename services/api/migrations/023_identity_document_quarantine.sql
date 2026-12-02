ALTER TABLE vexel.identity_submissions ALTER COLUMN document DROP NOT NULL;

CREATE TABLE vexel.identity_document_objects (
  submission_id uuid PRIMARY KEY REFERENCES vexel.identity_submissions(id),
  payload bytea NOT NULL CHECK (octet_length(payload) BETWEEN 5 AND 262144),
  expires_at timestamptz NOT NULL
);
CREATE TABLE vexel.identity_document_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  submission_id uuid NOT NULL REFERENCES vexel.identity_submissions(id),
  outcome text NOT NULL CHECK (outcome IN ('quarantined','clean_fixture','rejected','scanner_unavailable','expired_deleted')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(submission_id,outcome)
);
REVOKE ALL ON vexel.identity_document_objects,vexel.identity_document_events FROM PUBLIC;
CREATE TRIGGER immutable_document_events BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.identity_document_events
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
