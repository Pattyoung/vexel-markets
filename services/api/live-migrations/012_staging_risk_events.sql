CREATE TABLE vexel_live.staging_risk_events (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES vexel_live.accounts,
  policy_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  status text NOT NULL CHECK(status IN ('healthy','margin_call','stop_out_eligible','valuation_unavailable')),
  quote_ids uuid[] NOT NULL,
  evidence jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX staging_risk_latest ON vexel_live.staging_risk_events(account_id,recorded_at DESC);
CREATE TRIGGER immutable_staging_risk_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.staging_risk_events
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();
CREATE TRIGGER staging_risk_boundary BEFORE INSERT ON vexel_live.staging_risk_events
FOR EACH ROW EXECUTE FUNCTION vexel_live.staging_instruction_boundary();
ALTER TABLE vexel_live.terminal_events DROP CONSTRAINT terminal_events_kind_check;
ALTER TABLE vexel_live.terminal_events ADD CHECK(kind IN ('quote','order','valuation','requote','instruction','risk'));
