CREATE TABLE vexel_live.terminal_events (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid REFERENCES vexel_live.accounts,
  instrument_id uuid REFERENCES vexel_live.instruments,
  source_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('quote','order','valuation','requote')),
  evidence jsonb NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(kind,source_id),
  CHECK((kind='quote')=(instrument_id IS NOT NULL)),
  CHECK((kind<>'quote')=(account_id IS NOT NULL))
);
CREATE INDEX terminal_account_events ON vexel_live.terminal_events(account_id,sequence);
CREATE TRIGGER immutable_terminal_events BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.terminal_events
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();

CREATE FUNCTION vexel_live.terminal_source_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='quotes' THEN
    IF NEW.origin='test_fixture' AND vexel_live.fixture_evidence_allowed() THEN
      INSERT INTO vexel_live.terminal_events(instrument_id,source_id,kind,evidence)
        VALUES(NEW.instrument_id,NEW.id,'quote',jsonb_build_object('quoteSequence',NEW.sequence::text));
    END IF;
  ELSIF TG_TABLE_NAME='requote_resolutions' THEN
    INSERT INTO vexel_live.terminal_events(account_id,source_id,kind,evidence)
      SELECT o.account_id,NEW.offer_id,'requote',jsonb_build_object('status',NEW.decision)
      FROM vexel_live.requote_offers q JOIN vexel_live.orders o ON o.id=q.original_order_id WHERE q.id=NEW.offer_id;
  ELSE
    INSERT INTO vexel_live.terminal_events(account_id,source_id,kind,evidence)
      VALUES(NEW.account_id,NEW.id,'order',jsonb_build_object('status',NEW.decision,'reason',NEW.reason));
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER terminal_quote AFTER INSERT ON vexel_live.quotes
FOR EACH ROW EXECUTE FUNCTION vexel_live.terminal_source_event();
CREATE TRIGGER terminal_order AFTER INSERT ON vexel_live.orders
FOR EACH ROW EXECUTE FUNCTION vexel_live.terminal_source_event();
CREATE TRIGGER terminal_requote AFTER INSERT ON vexel_live.requote_resolutions
FOR EACH ROW EXECUTE FUNCTION vexel_live.terminal_source_event();

CREATE FUNCTION vexel_live.notify_terminal_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('vexel_terminal','changed');
  RETURN NEW;
END;
$$;
CREATE TRIGGER notify_terminal AFTER INSERT ON vexel_live.terminal_events
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.notify_terminal_event();
