CREATE TABLE vexel_live.staging_instructions (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES vexel_live.accounts,
  instrument_id uuid NOT NULL REFERENCES vexel_live.instruments,
  position_id uuid,
  kind text NOT NULL CHECK(kind IN ('limit','stop','stop_limit','protection')),
  side text NOT NULL CHECK(side IN ('buy','sell')),
  state text NOT NULL CHECK(state IN ('working','armed','cancelled','expired','rejected','filled')),
  revision integer NOT NULL CHECK(revision>0),
  terms jsonb NOT NULL CHECK(jsonb_typeof(terms)='object'),
  specification_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  execution_policy_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  risk_policy_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  entitlement_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  quote_cursor bigint NOT NULL CHECK(quote_cursor>0),
  expires_at timestamptz,
  CHECK((kind='protection')=(position_id IS NOT NULL))
);
CREATE UNIQUE INDEX staging_one_protection ON vexel_live.staging_instructions(position_id)
  WHERE kind='protection' AND state IN ('working','armed');
CREATE INDEX staging_instruction_work ON vexel_live.staging_instructions(instrument_id,quote_cursor)
  WHERE state IN ('working','armed');
CREATE INDEX staging_instruction_account ON vexel_live.staging_instructions(account_id,id);
CREATE TABLE vexel_live.staging_instruction_history (
  id uuid PRIMARY KEY,
  instruction_id uuid NOT NULL REFERENCES vexel_live.staging_instructions,
  actor uuid NOT NULL REFERENCES vexel_live.identities,
  correlation uuid NOT NULL,
  decision text NOT NULL,
  quote_id uuid REFERENCES vexel_live.quotes,
  order_id uuid REFERENCES vexel_live.orders,
  evidence jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX staging_history_order ON vexel_live.staging_instruction_history(instruction_id,recorded_at DESC);
CREATE TRIGGER immutable_staging_instruction_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.staging_instruction_history
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();

CREATE TABLE vexel_live.staging_instruction_requests (
  account_id uuid NOT NULL REFERENCES vexel_live.accounts,
  request_key text NOT NULL,
  fingerprint text NOT NULL,
  result jsonb NOT NULL,
  PRIMARY KEY(account_id,request_key)
);
CREATE TRIGGER immutable_staging_instruction_requests BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.staging_instruction_requests
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();

CREATE FUNCTION vexel_live.staging_instruction_boundary() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT vexel_live.fixture_evidence_allowed() OR to_regnamespace('vexel') IS NOT NULL
  THEN RAISE EXCEPTION 'Staging instruction capability required' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER staging_instruction_boundary BEFORE INSERT OR UPDATE ON vexel_live.staging_instructions
FOR EACH ROW EXECUTE FUNCTION vexel_live.staging_instruction_boundary();

ALTER TABLE vexel_live.terminal_events DROP CONSTRAINT terminal_events_kind_check;
ALTER TABLE vexel_live.terminal_events ADD CHECK(kind IN ('quote','order','valuation','requote','instruction'));
