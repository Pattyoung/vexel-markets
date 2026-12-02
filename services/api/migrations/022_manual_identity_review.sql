CREATE TABLE vexel.identity_submissions (
  id uuid PRIMARY KEY,
  customer_actor uuid NOT NULL REFERENCES vexel.users(id),
  document bytea NOT NULL CHECK (octet_length(document) BETWEEN 5 AND 262144),
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX identity_submissions_customer ON vexel.identity_submissions(customer_actor,submitted_at DESC,id);
CREATE TABLE vexel.identity_reviews (
  submission_id uuid PRIMARY KEY REFERENCES vexel.identity_submissions(id),
  reviewer uuid NOT NULL REFERENCES vexel.users(id),
  decision text NOT NULL CHECK (decision IN ('approved','rejected','more_information')),
  feedback text NOT NULL CHECK (length(feedback) BETWEEN 5 AND 300),
  reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER immutable_identity_submissions BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.identity_submissions
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_identity_reviews BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.identity_reviews
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
