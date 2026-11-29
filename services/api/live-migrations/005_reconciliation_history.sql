ALTER TABLE vexel_live.accounts ADD UNIQUE(id,legal_entity,currency);
ALTER TABLE vexel_live.account_books ADD FOREIGN KEY(account_id,entity,currency) REFERENCES vexel_live.accounts(id,legal_entity,currency);

CREATE FUNCTION vexel_live.check_filled_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vexel_live.fills WHERE order_id=NEW.id)
  THEN RAISE EXCEPTION 'Filled order requires a committed fill'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER complete_filled_order AFTER INSERT ON vexel_live.orders
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.decision='filled') EXECUTE FUNCTION vexel_live.check_filled_order();

CREATE TABLE vexel_live.reconciliation_runs (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES vexel_live.accounts,
  started_by uuid NOT NULL,
  reviewer_role text GENERATED ALWAYS AS ('policy_reviewer'::text) STORED,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  report jsonb NOT NULL CHECK(jsonb_typeof(report)='object'),
  FOREIGN KEY(started_by,reviewer_role) REFERENCES vexel_live.identities(id,role)
);
CREATE TABLE vexel_live.reconciliation_exceptions (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES vexel_live.reconciliation_runs,
  source_id uuid NOT NULL,
  reason text NOT NULL,
  severity text NOT NULL CHECK(severity IN ('critical','warning'))
);
CREATE TABLE vexel_live.reconciliation_resolutions (
  id uuid PRIMARY KEY,
  exception_id uuid NOT NULL REFERENCES vexel_live.reconciliation_exceptions,
  reviewer uuid NOT NULL,
  reviewer_role text GENERATED ALWAYS AS ('policy_reviewer'::text) STORED,
  evidence_reference text NOT NULL CHECK(length(btrim(evidence_reference)) BETWEEN 1 AND 255),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(reviewer,reviewer_role) REFERENCES vexel_live.identities(id,role)
);
CREATE VIEW vexel_live.reconciliation_open_exceptions AS
SELECT e.*,r.account_id,r.recorded_at FROM vexel_live.reconciliation_exceptions e
JOIN vexel_live.reconciliation_runs r ON r.id=e.run_id
WHERE NOT EXISTS (SELECT 1 FROM vexel_live.reconciliation_resolutions s WHERE s.exception_id=e.id);
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['reconciliation_runs','reconciliation_exceptions','reconciliation_resolutions'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.%I
      FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change()',relation);
    EXECUTE format('REVOKE ALL ON vexel_live.%I FROM PUBLIC',relation);
  END LOOP;
END;
$$;
REVOKE ALL ON vexel_live.reconciliation_open_exceptions FROM PUBLIC;

CREATE FUNCTION vexel_live.lock_quote_stream() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM vexel_live.instruments WHERE id=NEW.instrument_id FOR UPDATE;
  IF NEW.sequence<=coalesce((SELECT max(sequence) FROM vexel_live.quotes WHERE instrument_id=NEW.instrument_id),0)
  THEN RAISE EXCEPTION 'Quote sequence must advance'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER lock_quote_stream BEFORE INSERT ON vexel_live.quotes
FOR EACH ROW EXECUTE FUNCTION vexel_live.lock_quote_stream();
