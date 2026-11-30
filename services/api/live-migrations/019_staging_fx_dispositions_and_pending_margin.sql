CREATE TABLE vexel_live.fx_settlement_dispositions (
  request_id uuid PRIMARY KEY REFERENCES vexel_live.fx_settlement_requests,
  actor uuid NOT NULL REFERENCES vexel_live.identities,
  decision text NOT NULL CHECK(decision IN ('cancelled','rejected')),
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON vexel_live.fx_settlement_dispositions FROM PUBLIC;
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.fx_settlement_dispositions
  FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();

CREATE FUNCTION vexel_live.guard_fx_settlement_disposition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE request_id uuid;
BEGIN
  IF NOT vexel_live.fixture_evidence_allowed() THEN RAISE EXCEPTION 'Staging FX only'; END IF;
  IF TG_TABLE_NAME='fx_settlements' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.id::text,181));
    IF EXISTS(SELECT 1 FROM vexel_live.fx_settlement_dispositions d WHERE d.request_id=NEW.id)
    THEN RAISE EXCEPTION 'FX settlement request was declined'; END IF;
  ELSE
    request_id:=NEW.request_id;
    PERFORM pg_advisory_xact_lock(hashtextextended(request_id::text,181));
    IF EXISTS(SELECT 1 FROM vexel_live.fx_settlements s WHERE s.id=request_id) OR NOT EXISTS (
      SELECT 1 FROM vexel_live.fx_settlement_requests r JOIN vexel_live.identities i ON i.id=NEW.actor
      WHERE r.id=request_id AND ((NEW.decision='cancelled' AND r.requester=i.id AND i.role='operations')
        OR (NEW.decision='rejected' AND r.requester<>i.id AND i.role='finance'))
    ) THEN RAISE EXCEPTION 'FX settlement disposition is unavailable'; END IF;
    NEW.recorded_at:=clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER assert_not_declined BEFORE INSERT ON vexel_live.fx_settlements
  FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_fx_settlement_disposition();
CREATE TRIGGER assert_disposition BEFORE INSERT ON vexel_live.fx_settlement_dispositions
  FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_fx_settlement_disposition();

-- The pending instruction is the reservation record. The hold derives from its
-- pinned, immutable risk version and disappears on a terminal status transition.
CREATE VIEW vexel_live.pending_margin_reservations AS
SELECT i.id AS instruction_id,i.account_id,i.instrument_id,i.risk_policy_id,
  (i.terms->>'lots')::numeric AS lots,
  round((i.terms->>'lots')::numeric*(r.terms->>'marginPerLot')::numeric,c.precision) AS amount
FROM vexel_live.staging_instructions i
JOIN vexel_live.trading_versions r ON r.id=i.risk_policy_id AND r.kind='risk'
JOIN vexel_live.account_books b ON b.account_id=i.account_id JOIN vexel_live.charts c ON c.id=b.chart_id
WHERE i.kind<>'protection' AND i.state IN ('working','armed')
  AND r.terms->>'pendingMargin'='reserve_fixed_v1';
REVOKE ALL ON vexel_live.pending_margin_reservations FROM PUBLIC;
