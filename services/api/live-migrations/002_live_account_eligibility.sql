CREATE TABLE vexel_live.identities (
  id uuid PRIMARY KEY,
  issuer text NOT NULL CHECK(length(issuer) BETWEEN 1 AND 512),
  subject text NOT NULL CHECK(length(subject) BETWEEN 1 AND 255),
  role text NOT NULL CHECK(role IN ('customer','compliance_reviewer')),
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(issuer,subject),
  UNIQUE(id,role)
);
CREATE TABLE vexel_live.accounts (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL,
  customer_role text GENERATED ALWAYS AS ('customer'::text) STORED,
  legal_entity text NOT NULL CHECK(legal_entity~'^[a-z][a-z0-9_-]{1,79}$'),
  currency text NOT NULL CHECK(currency~'^[A-Z]{3}$'),
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(customer_id,customer_role) REFERENCES vexel_live.identities(id,role)
);
CREATE SEQUENCE vexel_live.account_eligibility_sequence;
CREATE TABLE vexel_live.account_eligibility (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES vexel_live.accounts,
  reviewer_id uuid NOT NULL,
  reviewer_role text GENERATED ALWAYS AS ('compliance_reviewer'::text) STORED,
  decision text NOT NULL CHECK(decision IN ('approved','suspended','rejected')),
  evidence_reference text NOT NULL CHECK(length(btrim(evidence_reference)) BETWEEN 1 AND 255),
  valid_until timestamptz,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  sequence bigint NOT NULL UNIQUE,
  FOREIGN KEY(reviewer_id,reviewer_role) REFERENCES vexel_live.identities(id,role),
  CHECK((decision='approved' AND valid_until IS NOT NULL AND valid_until>recorded_at)
    OR (decision<>'approved' AND valid_until IS NULL))
);
ALTER SEQUENCE vexel_live.account_eligibility_sequence OWNED BY vexel_live.account_eligibility.sequence;
CREATE INDEX live_account_eligibility_latest ON vexel_live.account_eligibility(account_id,sequence DESC);

CREATE FUNCTION vexel_live.lock_account_eligibility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM vexel_live.accounts WHERE id=NEW.account_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown live account' USING ERRCODE='23503'; END IF;
  -- Allocate precedence after acquiring the account lock. Commit order then governs each account.
  NEW.sequence:=nextval('vexel_live.account_eligibility_sequence');
  NEW.recorded_at:=clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER lock_account_eligibility BEFORE INSERT ON vexel_live.account_eligibility
FOR EACH ROW EXECUTE FUNCTION vexel_live.lock_account_eligibility();
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['identities','accounts','account_eligibility'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.%I
      FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change()',relation);
  END LOOP;
END;
$$;

CREATE VIEW vexel_live.current_account_eligibility AS
SELECT a.id AS account_id,a.customer_id,a.legal_entity,a.currency,e.id AS decision_id,e.decision,e.valid_until,
  coalesce(e.decision='approved' AND e.valid_until>clock_timestamp(),false) AS eligible
FROM vexel_live.accounts a LEFT JOIN LATERAL (
  SELECT id,decision,valid_until FROM vexel_live.account_eligibility h WHERE h.account_id=a.id ORDER BY h.sequence DESC LIMIT 1
) e ON true;
REVOKE ALL ON vexel_live.identities,vexel_live.accounts,vexel_live.account_eligibility,vexel_live.current_account_eligibility FROM PUBLIC;
