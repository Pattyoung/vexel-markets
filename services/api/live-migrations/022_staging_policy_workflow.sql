CREATE TABLE vexel_live.staging_policy_finance_reviews (
  version_id uuid PRIMARY KEY REFERENCES vexel_live.trading_version_reviews,
  reviewer uuid NOT NULL,
  reviewer_role text GENERATED ALWAYS AS ('finance'::text) STORED,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(reviewer,reviewer_role) REFERENCES vexel_live.identities(id,role)
);
CREATE TABLE vexel_live.staging_policy_declines (
  version_id uuid PRIMARY KEY REFERENCES vexel_live.trading_versions,
  reviewer uuid NOT NULL,
  reviewer_role text GENERATED ALWAYS AS ('policy_reviewer'::text) STORED,
  decision text NOT NULL CHECK(decision IN ('rejected','returned')),
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(reviewer,reviewer_role) REFERENCES vexel_live.identities(id,role)
);
REVOKE ALL ON vexel_live.staging_policy_finance_reviews,vexel_live.staging_policy_declines FROM PUBLIC;
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.staging_policy_finance_reviews
  FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.staging_policy_declines
  FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();

CREATE FUNCTION vexel_live.guard_staging_policy_workflow() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE proposal vexel_live.trading_versions%ROWTYPE;
BEGIN
  SELECT * INTO STRICT proposal FROM vexel_live.trading_versions WHERE id=NEW.version_id;
  IF proposal.terms->>'staffWorkflow' IS DISTINCT FROM 'staging_v1' THEN
    IF TG_TABLE_NAME IN ('staging_policy_finance_reviews','staging_policy_declines')
    THEN RAISE EXCEPTION 'Staging policy version is required'; END IF;
    RETURN NEW;
  END IF;
  IF NOT vexel_live.fixture_evidence_allowed() OR proposal.kind NOT IN ('risk','specification')
    THEN RAISE EXCEPTION 'Staging policy boundary'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.version_id::text,220));
  IF EXISTS(SELECT 1 FROM vexel_live.staging_policy_declines d WHERE d.version_id=NEW.version_id)
    THEN RAISE EXCEPTION 'Proposal was declined'; END IF;
  IF TG_TABLE_NAME='staging_policy_declines' AND EXISTS(
    SELECT 1 FROM vexel_live.trading_version_activations a WHERE a.version_id=NEW.version_id)
    THEN RAISE EXCEPTION 'Active proposal must be retired'; END IF;
  IF TG_TABLE_NAME='trading_version_activations' THEN
    IF NOT EXISTS(SELECT 1 FROM vexel_live.staging_policy_finance_reviews f WHERE f.version_id=NEW.version_id)
      THEN RAISE EXCEPTION 'Finance approval required'; END IF;
    IF proposal.kind='specification' AND NOT EXISTS(
      SELECT 1 FROM vexel_live.effective_trading_versions t WHERE t.instrument_id=proposal.instrument_id
        AND t.kind='test_entitlement' AND t.terms->>'provider'=proposal.terms->>'provider'
        AND t.terms->>'feed'=proposal.terms->>'feed')
      THEN RAISE EXCEPTION 'Effective staging price authority required'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER workflow_staging_review BEFORE INSERT ON vexel_live.trading_version_reviews
  FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_staging_policy_workflow();
CREATE TRIGGER workflow_staging_activation BEFORE INSERT ON vexel_live.trading_version_activations
  FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_staging_policy_workflow();
CREATE TRIGGER workflow_staging_finance BEFORE INSERT ON vexel_live.staging_policy_finance_reviews
  FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_staging_policy_workflow();
CREATE TRIGGER workflow_staging_decline BEFORE INSERT ON vexel_live.staging_policy_declines
  FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_staging_policy_workflow();
