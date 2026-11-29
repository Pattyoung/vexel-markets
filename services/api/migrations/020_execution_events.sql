ALTER TABLE vexel.market_incidents ADD COLUMN event_id uuid UNIQUE;

CREATE TABLE vexel.execution_event_heads (
  stream text NOT NULL CHECK(stream IN ('market','account')),
  subject uuid NOT NULL,
  sequence bigint NOT NULL CHECK(sequence>0),
  PRIMARY KEY(stream,subject)
);
CREATE TABLE vexel.execution_events (
  stream text NOT NULL,
  subject uuid NOT NULL,
  sequence bigint NOT NULL CHECK(sequence>0),
  source_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('quote','market_state','fill','cash','financing')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(stream,subject,sequence),
  UNIQUE(stream,subject,kind,source_id),
  FOREIGN KEY(stream,subject) REFERENCES vexel.execution_event_heads
);
CREATE TRIGGER immutable_execution_events BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.execution_events
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

CREATE TABLE vexel.execution_event_checkpoints (
  consumer text NOT NULL,
  stream text NOT NULL,
  subject uuid NOT NULL,
  sequence bigint NOT NULL DEFAULT 0 CHECK(sequence>=0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(consumer,stream,subject),
  FOREIGN KEY(stream,subject) REFERENCES vexel.execution_event_heads
);
CREATE TABLE vexel.execution_event_receipts (
  consumer text NOT NULL,
  stream text NOT NULL,
  subject uuid NOT NULL,
  sequence bigint NOT NULL,
  target uuid NOT NULL,
  outcome text NOT NULL,
  PRIMARY KEY(consumer,stream,subject,sequence,target),
  FOREIGN KEY(stream,subject,sequence) REFERENCES vexel.execution_events
);
CREATE TRIGGER immutable_execution_event_receipts BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.execution_event_receipts
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TABLE vexel.execution_event_failures (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  consumer text NOT NULL,
  stream text NOT NULL,
  subject uuid NOT NULL,
  sequence bigint NOT NULL,
  reason text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER immutable_execution_event_failures BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.execution_event_failures
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

CREATE FUNCTION vexel.append_execution_event(event_stream text,event_subject uuid,event_kind text,event_source uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE next_sequence bigint;
BEGIN
  INSERT INTO vexel.execution_event_heads AS h VALUES(event_stream,event_subject,1)
  ON CONFLICT(stream,subject) DO UPDATE SET sequence=h.sequence+1 RETURNING sequence INTO next_sequence;
  INSERT INTO vexel.execution_events(stream,subject,sequence,source_id,kind)
    VALUES(event_stream,event_subject,next_sequence,event_source,event_kind);
END;
$$;

CREATE FUNCTION vexel.enqueue_fill_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM vexel.append_execution_event('account',account_id,'fill',NEW.id)
    FROM vexel.order_decisions WHERE id=NEW.order_id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER enqueue_fill_event AFTER INSERT ON vexel.execution_fills
FOR EACH ROW EXECUTE FUNCTION vexel.enqueue_fill_event();

CREATE FUNCTION vexel.enqueue_cash_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE account uuid;
BEGIN
  FOR account IN SELECT DISTINCT id FROM unnest(ARRAY[NEW.source_id,NEW.destination_id]) AS ids(id)
    WHERE id IS NOT NULL ORDER BY id
  LOOP
    PERFORM vexel.append_execution_event('account',account,'cash',NEW.id);
  END LOOP;
  RETURN NEW;
END;
$$;
CREATE TRIGGER enqueue_cash_event AFTER INSERT ON vexel.operations
FOR EACH ROW EXECUTE FUNCTION vexel.enqueue_cash_event();

CREATE INDEX trade_instructions_instrument ON vexel.trade_instructions(instrument_id,id);

CREATE FUNCTION vexel.guard_automated_fill_quote() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM vexel.order_decisions WHERE id=NEW.order_id
    AND (request_key LIKE 'instruction:%' OR request_key LIKE 'risk:%'))
    AND NOT EXISTS (
      SELECT 1 FROM vexel.broker_quotes q
      JOIN vexel.market_heads h ON h.instrument_id=q.instrument_id AND h.policy_id=q.policy_id
      JOIN vexel.reference_ticks r ON r.id=q.reference_id
      JOIN vexel.instruments i ON i.id=q.instrument_id
      WHERE q.id=NEW.quote_id AND h.state->>'quoteId'=q.id::text AND h.state->>'status'='available'
        AND h.provider='sourced-replay' AND r.provider=h.provider AND i.listed AND q.valid_until>clock_timestamp()
    )
  THEN RAISE EXCEPTION 'Automated execution quote unavailable at fill insertion' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_automated_fill_quote BEFORE INSERT ON vexel.execution_fills
FOR EACH ROW EXECUTE FUNCTION vexel.guard_automated_fill_quote();

CREATE FUNCTION vexel.enqueue_financing_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM vexel.append_execution_event('account',NEW.account_id,'financing',NEW.id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER enqueue_financing_event AFTER INSERT ON vexel.trade_charges
FOR EACH ROW WHEN (NEW.kind='financing') EXECUTE FUNCTION vexel.enqueue_financing_event();
