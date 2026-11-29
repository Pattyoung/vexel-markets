ALTER TABLE vexel_live.identities DROP CONSTRAINT identities_role_check;
ALTER TABLE vexel_live.identities ADD CHECK(role IN (
  'customer','compliance_reviewer','policy_author','policy_reviewer','policy_activator'));

CREATE TABLE vexel_live.instruments (
  id uuid PRIMARY KEY,
  symbol text NOT NULL UNIQUE CHECK(length(symbol) BETWEEN 1 AND 48),
  asset_class text NOT NULL CHECK(asset_class IN ('forex','metals','energies','indices','stocks','crypto'))
);
CREATE TABLE vexel_live.trading_versions (
  id uuid PRIMARY KEY,
  instrument_id uuid NOT NULL REFERENCES vexel_live.instruments,
  kind text NOT NULL CHECK(kind IN ('specification','entitlement','execution','risk')),
  terms jsonb NOT NULL CHECK(jsonb_typeof(terms)='object' AND terms @> '{"environment":"live"}'::jsonb),
  effective_window tstzrange NOT NULL CHECK(NOT isempty(effective_window)
    AND NOT lower_inf(effective_window) AND NOT upper_inf(effective_window)
    AND lower_inc(effective_window) AND NOT upper_inc(effective_window)),
  proposed_by uuid NOT NULL,
  proposer_role text GENERATED ALWAYS AS ('policy_author'::text) STORED,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(proposed_by,proposer_role) REFERENCES vexel_live.identities(id,role)
);
CREATE TABLE vexel_live.trading_version_reviews (
  version_id uuid PRIMARY KEY REFERENCES vexel_live.trading_versions,
  reviewer uuid NOT NULL,
  reviewer_role text GENERATED ALWAYS AS ('policy_reviewer'::text) STORED,
  evidence_reference text NOT NULL CHECK(length(btrim(evidence_reference)) BETWEEN 1 AND 255),
  reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(reviewer,reviewer_role) REFERENCES vexel_live.identities(id,role)
);
CREATE TABLE vexel_live.trading_version_activations (
  version_id uuid PRIMARY KEY REFERENCES vexel_live.trading_version_reviews,
  activated_by uuid NOT NULL,
  activator_role text GENERATED ALWAYS AS ('policy_activator'::text) STORED,
  activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(activated_by,activator_role) REFERENCES vexel_live.identities(id,role)
);
CREATE TABLE vexel_live.trading_version_retirements (
  version_id uuid PRIMARY KEY REFERENCES vexel_live.trading_version_activations,
  retired_by uuid NOT NULL,
  retire_role text GENERATED ALWAYS AS ('policy_activator'::text) STORED,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
  retired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(retired_by,retire_role) REFERENCES vexel_live.identities(id,role)
);
CREATE INDEX live_trading_version_lookup ON vexel_live.trading_versions(instrument_id,kind);

CREATE FUNCTION vexel_live.lock_trading_version_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE proposal vexel_live.trading_versions%ROWTYPE;
BEGIN
  SELECT * INTO STRICT proposal FROM vexel_live.trading_versions WHERE id=NEW.version_id;
  PERFORM 1 FROM vexel_live.instruments WHERE id=proposal.instrument_id FOR UPDATE;
  IF TG_TABLE_NAME='trading_version_retirements' THEN
    NEW.retired_at:=clock_timestamp();
    RETURN NEW;
  END IF;
  IF upper(proposal.effective_window)<=clock_timestamp() OR EXISTS (
    SELECT 1 FROM vexel_live.trading_versions v
    JOIN vexel_live.trading_version_activations a ON a.version_id=v.id
    WHERE v.instrument_id=proposal.instrument_id AND v.kind=proposal.kind
      AND v.effective_window && proposal.effective_window
      AND NOT EXISTS (SELECT 1 FROM vexel_live.trading_version_retirements r WHERE r.version_id=v.id)
  ) THEN RAISE EXCEPTION 'Live authority window expired or overlaps an active policy' USING ERRCODE='23514'; END IF;
  IF proposal.kind='entitlement' AND (
    NOT proposal.terms @> '{"liveStatus":"LIVE_AUTHORIZED","internalUse":true,"customerDisplay":true,"derivedPricing":true,"commercialExecution":true}'::jsonb
    OR length(btrim(coalesce(proposal.terms->>'agreementReference','')))=0
    OR length(btrim(coalesce(proposal.terms->>'provider','')))=0
    OR proposal.terms->>'provider'='sourced-replay'
    OR length(btrim(coalesce(proposal.terms->>'feed','')))=0
    OR length(btrim(coalesce(proposal.terms->>'providerSymbol','')))=0
  ) THEN RAISE EXCEPTION 'Live executable pricing rights are incomplete' USING ERRCODE='23514'; END IF;
  NEW.activated_at:=clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER lock_activation BEFORE INSERT ON vexel_live.trading_version_activations
FOR EACH ROW EXECUTE FUNCTION vexel_live.lock_trading_version_transition();
CREATE TRIGGER lock_retirement BEFORE INSERT ON vexel_live.trading_version_retirements
FOR EACH ROW EXECUTE FUNCTION vexel_live.lock_trading_version_transition();

CREATE VIEW vexel_live.effective_trading_versions AS
SELECT v.* FROM vexel_live.trading_versions v
JOIN vexel_live.trading_version_activations a ON a.version_id=v.id
WHERE a.activated_at<=clock_timestamp() AND v.effective_window @> clock_timestamp()
  AND NOT EXISTS (SELECT 1 FROM vexel_live.trading_version_retirements r WHERE r.version_id=v.id);

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['instruments','trading_versions','trading_version_reviews',
    'trading_version_activations','trading_version_retirements'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.%I
      FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change()',relation);
    EXECUTE format('REVOKE ALL ON vexel_live.%I FROM PUBLIC',relation);
  END LOOP;
END;
$$;
REVOKE ALL ON vexel_live.effective_trading_versions FROM PUBLIC;

CREATE VIEW vexel_live.effective_instrument_authority AS
SELECT i.id AS instrument_id,s.id AS specification_id,g.id AS entitlement_id,e.id AS execution_policy_id,r.id AS risk_policy_id
FROM vexel_live.instruments i
JOIN vexel_live.effective_trading_versions s ON s.instrument_id=i.id AND s.kind='specification'
JOIN vexel_live.effective_trading_versions g ON g.instrument_id=i.id AND g.kind='entitlement'
JOIN vexel_live.effective_trading_versions e ON e.instrument_id=i.id AND e.kind='execution'
JOIN vexel_live.effective_trading_versions r ON r.instrument_id=i.id AND r.kind='risk'
WHERE e.terms @> '{"model":"instant","exactPrice":true}'::jsonb
  AND s.terms->>'provider'=g.terms->>'provider' AND s.terms->>'feed'=g.terms->>'feed';
REVOKE ALL ON vexel_live.effective_instrument_authority FROM PUBLIC;
