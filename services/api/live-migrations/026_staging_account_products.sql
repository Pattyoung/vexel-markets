ALTER TABLE vexel_live.trading_versions DROP CONSTRAINT trading_versions_kind_check;
ALTER TABLE vexel_live.trading_versions ADD CHECK(kind IN
  ('specification','entitlement','execution','risk','test_entitlement','account_risk','history_rights','account_product'));

CREATE TABLE vexel_live.staging_account_configurations (
  account_id uuid PRIMARY KEY REFERENCES vexel_live.accounts,
  policy_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  account_type text NOT NULL,
  leverage integer NOT NULL CHECK (leverage>0),
  request_key uuid NOT NULL,
  UNIQUE(account_id,policy_id)
);
CREATE TABLE vexel_live.staging_account_closures (
  account_id uuid PRIMARY KEY REFERENCES vexel_live.accounts,
  closed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON vexel_live.staging_account_configurations,vexel_live.staging_account_closures FROM PUBLIC;
CREATE TRIGGER immutable_account_configuration BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.staging_account_configurations
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();
CREATE TRIGGER immutable_account_closure BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.staging_account_closures
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();

CREATE OR REPLACE VIEW vexel_live.current_account_eligibility AS
SELECT a.id AS account_id,a.customer_id,a.legal_entity,a.currency,e.id AS decision_id,
  CASE WHEN x.account_id IS NOT NULL THEN 'closed' ELSE e.decision END AS decision,e.valid_until,
  coalesce(e.decision='approved' AND e.valid_until>clock_timestamp() AND x.account_id IS NULL,false) AS eligible
FROM vexel_live.accounts a LEFT JOIN LATERAL (
  SELECT id,decision,valid_until FROM vexel_live.account_eligibility h WHERE h.account_id=a.id ORDER BY h.sequence DESC LIMIT 1
) e ON true LEFT JOIN vexel_live.staging_account_closures x ON x.account_id=a.id;

CREATE FUNCTION vexel_live.guard_staging_account_product() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind='account_product' AND (NOT vexel_live.fixture_evidence_allowed()
    OR NEW.terms->>'staffWorkflow' IS DISTINCT FROM 'staging_v1')
  THEN RAISE EXCEPTION 'Account products require the isolated staging workflow'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_staging_account_product BEFORE INSERT ON vexel_live.trading_versions
FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_staging_account_product();

CREATE OR REPLACE FUNCTION vexel_live.guard_staging_policy_workflow() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE proposal vexel_live.trading_versions%ROWTYPE;
BEGIN
  SELECT * INTO STRICT proposal FROM vexel_live.trading_versions WHERE id=NEW.version_id;
  IF proposal.terms->>'staffWorkflow' IS DISTINCT FROM 'staging_v1' THEN
    IF TG_TABLE_NAME IN ('staging_policy_finance_reviews','staging_policy_declines')
    THEN RAISE EXCEPTION 'Staging policy version is required'; END IF;
    RETURN NEW;
  END IF;
  IF NOT vexel_live.fixture_evidence_allowed() OR proposal.kind NOT IN ('risk','specification','account_risk','history_rights','account_product')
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
