ALTER TABLE vexel_live.trading_versions DROP CONSTRAINT trading_versions_kind_check;
ALTER TABLE vexel_live.trading_versions ADD CHECK(kind IN ('specification','entitlement','execution','risk','test_entitlement'));

CREATE TABLE vexel_live.charts (
  id uuid PRIMARY KEY,
  entity text NOT NULL,
  currency text NOT NULL CHECK(currency~'^[A-Z]{3}$'),
  precision smallint NOT NULL CHECK(precision BETWEEN 0 AND 10),
  active_window tstzrange NOT NULL CHECK(NOT isempty(active_window) AND NOT lower_inf(active_window) AND NOT upper_inf(active_window)),
  approved_by uuid NOT NULL,
  approver_role text GENERATED ALWAYS AS ('policy_reviewer'::text) STORED,
  evidence_reference text NOT NULL CHECK(length(btrim(evidence_reference))>0),
  FOREIGN KEY(approved_by,approver_role) REFERENCES vexel_live.identities(id,role),
  UNIQUE(id,entity,currency)
);
CREATE TABLE vexel_live.chart_accounts (
  chart_id uuid NOT NULL REFERENCES vexel_live.charts,
  purpose text NOT NULL CHECK(purpose IN ('customer_liability','cash_control','dealing','commission','broker_control')),
  code text NOT NULL CHECK(length(btrim(code))>0),
  book text NOT NULL CHECK(book IN ('customer','broker')),
  PRIMARY KEY(chart_id,purpose),
  UNIQUE(chart_id,book,code),
  UNIQUE(chart_id,book,purpose),
  CHECK((book='customer')=(purpose IN ('customer_liability','cash_control')))
);
CREATE TABLE vexel_live.account_books (
  account_id uuid PRIMARY KEY REFERENCES vexel_live.accounts,
  chart_id uuid NOT NULL,
  entity text NOT NULL,
  currency text NOT NULL,
  UNIQUE(account_id,chart_id,entity,currency),
  FOREIGN KEY(chart_id,entity,currency) REFERENCES vexel_live.charts(id,entity,currency)
);
CREATE TABLE vexel_live.quotes (
  id uuid PRIMARY KEY,
  instrument_id uuid NOT NULL REFERENCES vexel_live.instruments,
  entitlement_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  spread_version_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  origin text NOT NULL CHECK(origin IN ('commercial','test_fixture')),
  provider text NOT NULL,
  feed text NOT NULL,
  provider_symbol text NOT NULL,
  observation_id text NOT NULL,
  source_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  valid_until timestamptz NOT NULL CHECK(valid_until>source_at),
  sequence bigint NOT NULL CHECK(sequence>0),
  reference_bid numeric NOT NULL CHECK(reference_bid>0),
  reference_ask numeric NOT NULL CHECK(reference_ask>=reference_bid),
  bid numeric NOT NULL CHECK(bid>0),
  ask numeric NOT NULL CHECK(ask>bid),
  evidence jsonb NOT NULL,
  UNIQUE(instrument_id,sequence),
  UNIQUE(provider,feed,provider_symbol,observation_id)
);
CREATE TABLE vexel_live.orders (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES vexel_live.accounts,
  instrument_id uuid NOT NULL REFERENCES vexel_live.instruments,
  customer_id uuid NOT NULL REFERENCES vexel_live.identities,
  correlation_id uuid NOT NULL,
  request_key text NOT NULL,
  fingerprint text NOT NULL,
  quote_id uuid NOT NULL REFERENCES vexel_live.quotes,
  approval_id uuid NOT NULL REFERENCES vexel_live.account_eligibility,
  decision text NOT NULL CHECK(decision IN ('filled','rejected')),
  reason text NOT NULL,
  request jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(account_id,request_key)
);
CREATE TABLE vexel_live.fills (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL UNIQUE REFERENCES vexel_live.orders,
  position_id uuid NOT NULL,
  version integer NOT NULL CHECK(version>0),
  specification_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  entitlement_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  execution_policy_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  risk_policy_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  price numeric NOT NULL CHECK(price>0),
  delta numeric NOT NULL CHECK(delta<>0),
  remaining numeric NOT NULL,
  margin numeric NOT NULL CHECK(margin>=0 AND (remaining<>0 OR margin=0)),
  pnl numeric NOT NULL,
  commission numeric NOT NULL CHECK(commission>=0),
  executed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(position_id,version)
);
CREATE TABLE vexel_live.allocations (
  fill_id uuid PRIMARY KEY REFERENCES vexel_live.fills,
  customer_lots numeric NOT NULL CHECK(customer_lots<>0),
  broker_lots numeric NOT NULL CHECK(broker_lots=-customer_lots)
);
CREATE TABLE vexel_live.journals (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid NOT NULL,
  chart_id uuid NOT NULL,
  entity text NOT NULL,
  currency text NOT NULL,
  event_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('test_seed','pnl','commission','reversal')),
  book text NOT NULL CHECK(book IN ('customer','broker')),
  debit text NOT NULL,
  credit text NOT NULL CHECK(credit<>debit),
  amount numeric NOT NULL CHECK(amount>0 AND amount<1e24),
  reverses bigint UNIQUE REFERENCES vexel_live.journals,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(event_id,kind,book),
  FOREIGN KEY(account_id,chart_id,entity,currency) REFERENCES vexel_live.account_books(account_id,chart_id,entity,currency),
  FOREIGN KEY(chart_id,book,debit) REFERENCES vexel_live.chart_accounts(chart_id,book,purpose),
  FOREIGN KEY(chart_id,book,credit) REFERENCES vexel_live.chart_accounts(chart_id,book,purpose),
  CHECK((kind='reversal')=(reverses IS NOT NULL))
);
CREATE TABLE vexel_live.test_opening_evidence (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES vexel_live.accounts,
  amount numeric NOT NULL CHECK(amount>0)
);
CREATE TABLE vexel_live.audit_outbox (
  event_id uuid PRIMARY KEY,
  kind text NOT NULL,
  actor uuid NOT NULL REFERENCES vexel_live.identities,
  correlation uuid NOT NULL,
  evidence jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE VIEW vexel_live.positions AS
SELECT DISTINCT ON (f.position_id) f.*,o.account_id,o.instrument_id
FROM vexel_live.fills f JOIN vexel_live.orders o ON o.id=f.order_id ORDER BY f.position_id,f.version DESC;
CREATE VIEW vexel_live.balances AS
SELECT a.id AS account_id,coalesce(sum(CASE WHEN j.credit='customer_liability' THEN j.amount
  WHEN j.debit='customer_liability' THEN -j.amount ELSE 0 END),0) AS balance
FROM vexel_live.accounts a LEFT JOIN vexel_live.journals j ON j.account_id=a.id AND j.book='customer' GROUP BY a.id;
CREATE FUNCTION vexel_live.fixture_evidence_allowed() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT current_database() ~ '^live_test_[a-f0-9]+$' AND to_regnamespace('vexel_fixture_capability') IS NOT NULL
$$;
CREATE FUNCTION vexel_live.guard_execution_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE original vexel_live.journals%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME='quotes' THEN
    IF NEW.origin='test_fixture' AND NOT vexel_live.fixture_evidence_allowed() THEN
      RAISE EXCEPTION 'Fixture quote requires an isolated test database';
    END IF;
  ELSIF TG_TABLE_NAME='trading_versions' THEN
    IF NOT vexel_live.fixture_evidence_allowed()
      OR NOT NEW.terms @> '{"purpose":"execution_fixture"}'::jsonb
      OR NEW.terms ? 'commercialExecution'
    THEN RAISE EXCEPTION 'Test authority is restricted to isolated fixtures'; END IF;
  ELSIF TG_TABLE_NAME='fills' THEN
    IF NOT vexel_live.fixture_evidence_allowed() OR NOT EXISTS (
      SELECT 1 FROM vexel_live.orders o JOIN vexel_live.quotes q ON q.id=o.quote_id
      JOIN vexel_live.effective_trading_versions t ON t.id=q.entitlement_id AND t.kind='test_entitlement'
      JOIN vexel_live.current_account_eligibility a ON a.account_id=o.account_id AND a.decision_id=o.approval_id AND a.eligible
      WHERE o.id=NEW.order_id AND o.decision='filled' AND q.origin='test_fixture' AND q.valid_until>clock_timestamp()
        AND q.entitlement_id=NEW.entitlement_id AND q.instrument_id=o.instrument_id
        AND NEW.price=CASE WHEN o.request->>'side'='buy' THEN q.ask ELSE q.bid END
        AND q.sequence=(SELECT max(current_quote.sequence) FROM vexel_live.quotes current_quote WHERE current_quote.instrument_id=q.instrument_id)
    ) THEN RAISE EXCEPTION 'Live fill release or quote evidence is unavailable'; END IF;
  ELSIF TG_TABLE_NAME='test_opening_evidence' THEN
    IF NOT vexel_live.fixture_evidence_allowed() THEN RAISE EXCEPTION 'Test balance evidence is disabled'; END IF;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM vexel_live.charts c WHERE c.id=NEW.chart_id AND scale(NEW.amount)<=c.precision
      AND c.active_window @> clock_timestamp()) THEN RAISE EXCEPTION 'Chart or accounting precision unavailable'; END IF;
    IF NEW.kind='test_seed' AND (NOT vexel_live.fixture_evidence_allowed() OR NOT EXISTS (
      SELECT 1 FROM vexel_live.test_opening_evidence e WHERE e.id=NEW.event_id AND e.account_id=NEW.account_id AND e.amount=NEW.amount
    )) THEN RAISE EXCEPTION 'Test balance evidence is required'; END IF;
    IF NEW.kind IN ('pnl','commission') AND NOT EXISTS (
      SELECT 1 FROM vexel_live.fills f JOIN vexel_live.orders o ON o.id=f.order_id
      WHERE f.id=NEW.event_id AND o.account_id=NEW.account_id
        AND NEW.amount=CASE WHEN NEW.kind='pnl' THEN abs(f.pnl) ELSE f.commission END
    ) THEN RAISE EXCEPTION 'Posting does not match its fill'; END IF;
    IF NEW.kind='reversal' THEN
      SELECT * INTO STRICT original FROM vexel_live.journals WHERE id=NEW.reverses;
      IF original.kind='reversal' OR ROW(original.account_id,original.chart_id,original.book,original.credit,original.debit,original.amount)
        IS DISTINCT FROM ROW(NEW.account_id,NEW.chart_id,NEW.book,NEW.debit,NEW.credit,NEW.amount)
      THEN RAISE EXCEPTION 'Reversal must offset the original posting'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER verify_quotes BEFORE INSERT ON vexel_live.quotes FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_execution_evidence();
CREATE TRIGGER verify_fixture_versions BEFORE INSERT ON vexel_live.trading_versions
FOR EACH ROW WHEN (NEW.kind='test_entitlement') EXECUTE FUNCTION vexel_live.guard_execution_evidence();
CREATE TRIGGER verify_fill BEFORE INSERT ON vexel_live.fills FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_execution_evidence();
CREATE TRIGGER verify_seed BEFORE INSERT ON vexel_live.test_opening_evidence FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_execution_evidence();
CREATE TRIGGER verify_journal BEFORE INSERT ON vexel_live.journals FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_execution_evidence();

CREATE FUNCTION vexel_live.check_fill_commit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vexel_live.allocations a WHERE a.fill_id=NEW.id AND a.customer_lots=NEW.delta)
    OR NOT EXISTS (SELECT 1 FROM vexel_live.audit_outbox a WHERE a.event_id=NEW.id AND a.kind='trade.executed.v1')
    OR (NEW.pnl<>0 AND (SELECT count(*) FROM vexel_live.journals WHERE event_id=NEW.id AND kind='pnl')<>2)
    OR (NEW.commission<>0 AND (SELECT count(*) FROM vexel_live.journals WHERE event_id=NEW.id AND kind='commission')<>2)
  THEN RAISE EXCEPTION 'Incomplete fill accounting or audit'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER complete_fill AFTER INSERT ON vexel_live.fills
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vexel_live.check_fill_commit();
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['charts','chart_accounts','account_books','quotes','orders','fills','allocations','journals','test_opening_evidence','audit_outbox'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.%I
      FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change()',relation);
    EXECUTE format('REVOKE ALL ON vexel_live.%I FROM PUBLIC',relation);
  END LOOP;
END;
$$;
