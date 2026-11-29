CREATE TABLE vexel.finance_versions (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK(kind IN ('currency','conversion','entitlement','correction')),
  scope text NOT NULL CHECK(length(scope) BETWEEN 1 AND 120),
  terms jsonb NOT NULL CHECK(jsonb_typeof(terms)='object'),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL CHECK(ends_at>starts_at),
  proposer uuid NOT NULL REFERENCES vexel.users
);
CREATE TABLE vexel.finance_approvals (
  version_id uuid PRIMARY KEY REFERENCES vexel.finance_versions,
  reviewer uuid NOT NULL REFERENCES vexel.users,
  approved_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE vexel.finance_activations (
  version_id uuid PRIMARY KEY REFERENCES vexel.finance_approvals,
  activator uuid NOT NULL REFERENCES vexel.users,
  activated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION vexel.check_finance_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v vexel.finance_versions%ROWTYPE;
BEGIN
  SELECT * INTO STRICT v FROM vexel.finance_versions WHERE id=NEW.version_id;
  PERFORM pg_advisory_xact_lock(hashtextextended(v.kind||':'||v.scope,74032853));
  IF TG_TABLE_NAME='finance_approvals' THEN
    IF v.proposer=NEW.reviewer THEN RAISE EXCEPTION 'Finance reviewer must be independent'; END IF;
  ELSE
    IF NEW.activator IN (v.proposer,(SELECT reviewer FROM vexel.finance_approvals WHERE version_id=v.id))
      OR v.ends_at<=clock_timestamp()
      OR EXISTS (SELECT 1 FROM vexel.finance_versions p JOIN vexel.finance_activations a ON a.version_id=p.id
        WHERE p.kind=v.kind AND p.scope=v.scope AND tstzrange(p.starts_at,p.ends_at,'[)') && tstzrange(v.starts_at,v.ends_at,'[)'))
    THEN RAISE EXCEPTION 'Finance activation conflicts with authority'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER finance_review BEFORE INSERT ON vexel.finance_approvals FOR EACH ROW EXECUTE FUNCTION vexel.check_finance_transition();
CREATE TRIGGER finance_activation BEFORE INSERT ON vexel.finance_activations FOR EACH ROW EXECUTE FUNCTION vexel.check_finance_transition();
CREATE VIEW vexel.effective_finance_versions AS
SELECT v.* FROM vexel.finance_versions v JOIN vexel.finance_activations a ON a.version_id=v.id
WHERE statement_timestamp()>=v.starts_at AND statement_timestamp()<v.ends_at;

CREATE TABLE vexel.fx_observations (
  id uuid PRIMARY KEY,
  entitlement_id uuid NOT NULL REFERENCES vexel.finance_versions,
  provider text NOT NULL,
  source_id text NOT NULL,
  base text NOT NULL CHECK(base ~ '^[A-Z]{3}$'),
  quote text NOT NULL CHECK(quote ~ '^[A-Z]{3}$' AND quote<>base),
  bid numeric NOT NULL CHECK(bid>0 AND bid<1e12 AND scale(bid)<=18),
  ask numeric NOT NULL CHECK(ask>=bid AND ask<1e12 AND scale(ask)<=18),
  observed_at timestamptz NOT NULL,
  effective_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  quality text NOT NULL CHECK(quality IN ('verified','rejected')),
  CHECK(observed_at<=received_at AND effective_at>=observed_at),
  UNIQUE(entitlement_id,source_id)
);
CREATE INDEX fx_rate_lookup ON vexel.fx_observations (base,quote,provider,effective_at DESC) WHERE quality='verified';

CREATE TABLE vexel.fx_settlements (
  execution_id uuid PRIMARY KEY REFERENCES vexel.execution_fills,
  policy_id uuid NOT NULL REFERENCES vexel.finance_versions,
  account_currency text NOT NULL,
  profit_currency text NOT NULL,
  functional_currency text NOT NULL,
  raw_profit numeric NOT NULL,
  original_profit numeric NOT NULL,
  account_profit numeric NOT NULL,
  functional_profit numeric NOT NULL,
  evidence jsonb NOT NULL
);
CREATE TABLE vexel.fx_journals (
  execution_id uuid NOT NULL REFERENCES vexel.fx_settlements,
  leg text NOT NULL CHECK(leg IN ('account','original','functional')),
  book text NOT NULL CHECK(book IN ('customer','broker')),
  currency text NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
  debit text NOT NULL,
  credit text NOT NULL CHECK(debit<>credit),
  amount numeric NOT NULL CHECK(amount>0 AND amount<1e24 AND scale(amount)<=12),
  PRIMARY KEY(execution_id,leg)
);
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['finance_versions','finance_approvals','finance_activations','fx_observations','fx_settlements','fx_journals']
  LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.%I FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change()',r);
  END LOOP;
END;
$$;

ALTER TABLE vexel.trading_accounts DROP CONSTRAINT trading_accounts_currency_check,
  ADD CONSTRAINT trading_accounts_currency_code CHECK(currency ~ '^[A-Z]{3}$');
ALTER TABLE vexel.ledger_accounts DROP CONSTRAINT ledger_accounts_currency_check,
  ADD CONSTRAINT ledger_accounts_currency_code CHECK(currency ~ '^[A-Z]{3}$');
ALTER TABLE vexel.operations DROP CONSTRAINT operations_currency_check,
  ADD CONSTRAINT operations_currency_code CHECK(currency ~ '^[A-Z]{3}$');
ALTER TABLE vexel.execution_fills ADD COLUMN fx_settlement_required boolean NOT NULL DEFAULT false;

CREATE VIEW vexel.fx_settlement_exceptions AS
SELECT e.execution_id,e.leg,e.expected_amount,j.amount AS posted_amount
FROM (
  SELECT s.execution_id,v.* FROM vexel.fx_settlements s CROSS JOIN LATERAL (VALUES
    ('account',s.account_currency,s.account_profit,'customer'),
    ('original',s.profit_currency,s.original_profit,'broker'),
    ('functional',s.functional_currency,s.functional_profit,'broker')
  ) v(leg,currency,expected_amount,book)
) e LEFT JOIN vexel.fx_journals j ON j.execution_id=e.execution_id AND j.leg=e.leg
WHERE (e.expected_amount=0 AND j.execution_id IS NOT NULL)
   OR (e.expected_amount<>0 AND (j.amount IS DISTINCT FROM abs(e.expected_amount)
     OR j.currency IS DISTINCT FROM e.currency OR j.book IS DISTINCT FROM e.book
     OR (e.leg='account' AND (CASE WHEN e.expected_amount>0 THEN j.credit ELSE j.debit END)<>'virtual_liability')));

CREATE FUNCTION vexel.require_fx_bundle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE eid uuid;
BEGIN
  IF TG_TABLE_NAME='execution_fills' THEN eid:=NEW.id; ELSE eid:=NEW.execution_id; END IF;
  IF EXISTS (SELECT 1 FROM vexel.execution_fills f JOIN vexel.order_decisions o ON o.id=f.order_id
    JOIN vexel.trading_accounts a ON a.id=o.account_id LEFT JOIN vexel.fx_settlements s ON s.execution_id=f.id
    WHERE f.id=eid AND (f.fx_settlement_required<>(s.execution_id IS NOT NULL)
      OR (f.fx_settlement_required AND (s.account_currency<>a.currency OR f.realized_pnl<>0
        OR EXISTS (SELECT 1 FROM vexel.fx_settlement_exceptions x WHERE x.execution_id=eid)))))
  THEN RAISE EXCEPTION 'FX settlement bundle is inconsistent' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER fx_fill_bundle AFTER INSERT ON vexel.execution_fills DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION vexel.require_fx_bundle();
CREATE CONSTRAINT TRIGGER fx_settlement_bundle AFTER INSERT ON vexel.fx_settlements DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION vexel.require_fx_bundle();
CREATE CONSTRAINT TRIGGER fx_journal_bundle AFTER INSERT ON vexel.fx_journals DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION vexel.require_fx_bundle();




CREATE FUNCTION vexel.guard_currency_use() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.currency='USD' THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='operations' THEN
    IF NOT EXISTS (SELECT 1 FROM vexel.effective_finance_versions v WHERE v.kind='currency' AND v.scope=NEW.currency
      AND v.terms->'virtualFunding'='true'::jsonb
      AND CASE WHEN v.terms->>'minorUnits' ~ '^([0-9]|1[0-2])$'
        THEN scale(trim_scale(NEW.amount))<=(v.terms->>'minorUnits')::integer ELSE false END)
    THEN RAISE EXCEPTION 'Currency is unavailable for virtual funding' USING ERRCODE='23514'; END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM vexel.effective_finance_versions v WHERE v.kind='currency' AND v.scope=NEW.currency)
    THEN RAISE EXCEPTION 'Trading account currency is unavailable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trading_account_currency_authority BEFORE INSERT ON vexel.trading_accounts
FOR EACH ROW EXECUTE FUNCTION vexel.guard_currency_use();
CREATE TRIGGER virtual_operation_currency_authority BEFORE INSERT ON vexel.operations
FOR EACH ROW EXECUTE FUNCTION vexel.guard_currency_use();

CREATE VIEW vexel.cash_currency_exceptions AS
WITH per_currency AS (
  SELECT a.currency,
    sum(CASE WHEN e.side='credit' THEN e.amount ELSE -e.amount END) FILTER (WHERE a.code='virtual_liability') AS liability,
    sum(CASE WHEN e.side='debit' THEN e.amount ELSE -e.amount END) FILTER (WHERE a.code='virtual_control') AS control,
    sum(CASE WHEN e.side='debit' THEN e.amount ELSE -e.amount END) FILTER (WHERE a.code='virtual_settlement') AS settlement,
    sum(CASE WHEN e.side='credit' THEN e.amount ELSE -e.amount END) FILTER (WHERE a.code='virtual_offset') AS broker_offset
  FROM vexel.ledger_accounts a JOIN vexel.ledger_entries e ON e.ledger_account_id=a.id GROUP BY a.currency
)
SELECT * FROM per_currency WHERE liability IS DISTINCT FROM control OR control IS DISTINCT FROM settlement OR settlement IS DISTINCT FROM broker_offset;


CREATE TABLE vexel.fx_corrections (
  id uuid PRIMARY KEY REFERENCES vexel.finance_versions,
  execution_id uuid UNIQUE NOT NULL REFERENCES vexel.fx_settlements,
  account_profit numeric NOT NULL,
  original_profit numeric NOT NULL,
  functional_profit numeric NOT NULL,
  evidence jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE vexel.fx_correction_journals (
  correction_id uuid NOT NULL REFERENCES vexel.fx_corrections,
  phase text NOT NULL CHECK(phase IN ('reversal','replacement')),
  leg text NOT NULL CHECK(leg IN ('account','original','functional')),
  book text NOT NULL CHECK(book IN ('customer','broker')),
  currency text NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
  debit text NOT NULL,
  credit text NOT NULL CHECK(debit<>credit),
  amount numeric NOT NULL CHECK(amount>0 AND amount<1e24 AND scale(amount)<=12),
  PRIMARY KEY(correction_id,phase,leg)
);
CREATE TRIGGER immutable_corrections BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.fx_corrections
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();
CREATE TRIGGER immutable_correction_journals BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.fx_correction_journals
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

CREATE VIEW vexel.fx_correction_exceptions AS
SELECT c.id AS correction_id,c.execution_id,v.leg,v.phase,v.expected_amount,j.amount AS posted_amount
FROM vexel.fx_corrections c JOIN vexel.fx_settlements s ON s.execution_id=c.execution_id
CROSS JOIN LATERAL (VALUES
  ('account','reversal',-s.account_profit,s.account_currency,'customer'),
  ('original','reversal',-s.original_profit,s.profit_currency,'broker'),
  ('functional','reversal',-s.functional_profit,s.functional_currency,'broker'),
  ('account','replacement',c.account_profit,s.account_currency,'customer'),
  ('original','replacement',c.original_profit,s.profit_currency,'broker'),
  ('functional','replacement',c.functional_profit,s.functional_currency,'broker')
) v(leg,phase,expected_amount,currency,book)
LEFT JOIN vexel.fx_correction_journals j ON j.correction_id=c.id AND j.leg=v.leg AND j.phase=v.phase
LEFT JOIN vexel.fx_journals original ON original.execution_id=c.execution_id AND original.leg=v.leg
WHERE (v.expected_amount=0 AND j.correction_id IS NOT NULL)
   OR (v.expected_amount<>0 AND (j.amount IS DISTINCT FROM abs(v.expected_amount)
      OR j.currency IS DISTINCT FROM v.currency OR j.book IS DISTINCT FROM v.book
      OR (v.phase='reversal' AND (j.debit IS DISTINCT FROM original.credit OR j.credit IS DISTINCT FROM original.debit))
      OR (v.leg='account' AND (CASE WHEN v.expected_amount>0 THEN j.credit ELSE j.debit END)<>'virtual_liability')));

CREATE FUNCTION vexel.require_fx_correction() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cid uuid;
BEGIN
  IF TG_TABLE_NAME='fx_corrections' THEN cid:=NEW.id; ELSE cid:=NEW.correction_id; END IF;
  IF EXISTS (SELECT 1 FROM vexel.fx_correction_exceptions WHERE correction_id=cid)
    OR NOT EXISTS (SELECT 1 FROM vexel.fx_corrections c JOIN vexel.finance_versions v ON v.id=c.id
      JOIN vexel.finance_activations a ON a.version_id=v.id
      WHERE c.id=cid AND v.kind='correction' AND v.scope=c.execution_id::text
        AND c.created_at>=v.starts_at AND c.created_at<v.ends_at)
  THEN RAISE EXCEPTION 'FX correction bundle is incomplete or unauthorized' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER fx_correction_bundle AFTER INSERT ON vexel.fx_corrections DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION vexel.require_fx_correction();
CREATE CONSTRAINT TRIGGER fx_correction_journal_bundle AFTER INSERT ON vexel.fx_correction_journals DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION vexel.require_fx_correction();

CREATE OR REPLACE VIEW vexel.trade_account_totals AS
SELECT a.id AS account_id,
  coalesce((SELECT sum(CASE WHEN j.credit_code='virtual_liability' THEN j.amount ELSE -j.amount END)
    FROM vexel.trade_journals j JOIN vexel.execution_fills f ON f.id=j.execution_id
    JOIN vexel.order_decisions o ON o.id=f.order_id WHERE o.account_id=a.id AND j.book='customer'),0)
  + coalesce((SELECT sum(CASE WHEN j.credit='virtual_liability' THEN j.amount ELSE -j.amount END)
    FROM vexel.fx_journals j JOIN vexel.execution_fills f ON f.id=j.execution_id
    JOIN vexel.order_decisions o ON o.id=f.order_id WHERE o.account_id=a.id AND j.leg='account'),0)
  + coalesce((SELECT sum(CASE WHEN j.credit='virtual_liability' THEN j.amount ELSE -j.amount END)
    FROM vexel.fx_correction_journals j JOIN vexel.fx_corrections c ON c.id=j.correction_id
    JOIN vexel.execution_fills f ON f.id=c.execution_id JOIN vexel.order_decisions o ON o.id=f.order_id
    WHERE o.account_id=a.id AND j.leg='account'),0) AS realized_pnl,
  coalesce((SELECT sum(p.remaining_margin) FROM vexel.execution_positions p WHERE p.account_id=a.id),0) AS used_margin
FROM vexel.trading_accounts a;


CREATE VIEW vexel.fx_evidence_exceptions AS
WITH evidence AS (
  SELECT execution_id,NULL::uuid AS correction_id,evidence FROM vexel.fx_settlements
  UNION ALL SELECT execution_id,id,evidence FROM vexel.fx_corrections
), legs AS (
  SELECT e.execution_id,e.correction_id,l.leg,e.evidence->l.leg AS conversion FROM evidence e
  CROSS JOIN (VALUES ('original'),('account'),('functional')) l(leg)
)
SELECT l.execution_id,l.correction_id,l.leg,'rate_observation_mismatch'::text AS reason
FROM legs l CROSS JOIN LATERAL jsonb_array_elements(l.conversion->'factors') f
LEFT JOIN vexel.fx_observations o ON o.id::text=f->>'observationId'
WHERE o.id IS NULL OR o.provider IS DISTINCT FROM f->>'provider'
  OR o.entitlement_id::text IS DISTINCT FROM f->>'entitlementId' OR o.quality<>'verified'
  OR (CASE f->>'side' WHEN 'bid' THEN o.bid WHEN 'ask' THEN o.ask END) IS DISTINCT FROM (f->>'rate')::numeric
UNION ALL
SELECT l.execution_id,l.correction_id,l.leg,'rounding_residual_mismatch'::text
FROM legs l WHERE
  ((l.conversion->>'numerator')::numeric-(l.conversion->>'amount')::numeric*(l.conversion->>'denominator')::numeric)
    *(l.conversion->>'residualDenominator')::numeric
  IS DISTINCT FROM (l.conversion->>'residualNumerator')::numeric*(l.conversion->>'denominator')::numeric;
