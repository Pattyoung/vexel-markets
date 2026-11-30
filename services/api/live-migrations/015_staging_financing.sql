ALTER TABLE vexel_live.journals DROP CONSTRAINT journals_kind_check;
ALTER TABLE vexel_live.journals ADD CHECK(kind IN ('test_seed','pnl','commission','reversal','financing'));
ALTER TABLE vexel_live.chart_accounts DROP CONSTRAINT chart_accounts_purpose_check;
ALTER TABLE vexel_live.chart_accounts ADD CHECK(purpose IN
  ('customer_liability','cash_control','dealing','commission','broker_control','financing_income','financing_expense'));
ALTER TABLE vexel_live.terminal_events DROP CONSTRAINT terminal_events_kind_check;
ALTER TABLE vexel_live.terminal_events ADD CHECK(kind IN ('quote','order','valuation','requote','instruction','risk','financing'));

-- Explicit calendar windows are reviewed with the contract. Each local business date can
-- appear only once. UTC instants carry an explicit offset, including on DST transition days.
CREATE FUNCTION vexel_live.financing_windows(terms jsonb)
RETURNS TABLE(business_date date,cutoff timestamptz,days integer) LANGUAGE sql STABLE AS $$
  SELECT w.business_date::date,w.cutoff::timestamptz,w.days
  FROM jsonb_to_recordset(terms->'windows') AS w(business_date text,cutoff text,days integer)
  JOIN pg_timezone_names z ON z.name=terms->>'timezone'
  WHERE w.business_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    AND w.cutoff ~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
    AND (w.cutoff::timestamptz AT TIME ZONE z.name)::date=w.business_date::date
    AND (NOT terms ? 'cutoffLocal' OR (w.cutoff::timestamptz AT TIME ZONE z.name)::time=(terms->>'cutoffLocal')::time)
    AND w.days BETWEEN 0 AND 31
    AND NOT (extract(isodow FROM w.business_date::date) IN (6,7) AND terms->>'weekends'='closed' AND w.days<>0)
    AND NOT (coalesce(terms->'holidays','[]') ? w.business_date AND w.days<>0)
$$;

CREATE FUNCTION vexel_live.valid_financing(terms jsonb) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_typeof(terms)='object' AND terms->>'method' IN ('cash_per_lot','points','annual_percent')
    AND terms->>'longRate' ~ '^-?[0-9]{1,16}(\.[0-9]{1,10})?$'
    AND terms->>'shortRate' ~ '^-?[0-9]{1,16}(\.[0-9]{1,10})?$'
    AND terms->>'currency' ~ '^[A-Z]{3}$'
    AND terms->>'precision' ~ '^(10|[0-9])$'
    AND terms->>'rounding'='half_away_from_zero'
    AND terms->>'weekends' IN ('closed','calendar')
    AND jsonb_typeof(terms->'holidays')='array'
    AND (NOT terms ? 'cutoffLocal' OR terms->>'cutoffLocal' ~ '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$')
    AND (NOT terms ? 'minCharge' OR terms->>'minCharge' ~ '^[0-9]{1,16}(\.[0-9]{1,10})?$')
    AND (NOT terms ? 'maxCharge' OR terms->>'maxCharge' ~ '^[0-9]{1,16}(\.[0-9]{1,10})?$')
    AND CASE WHEN terms ? 'minCharge' AND terms ? 'maxCharge'
      THEN (terms->>'minCharge')::numeric<=(terms->>'maxCharge')::numeric ELSE true END
    AND (terms->>'method'<>'points' OR terms->>'pointValue' ~ '^[0-9]{1,16}(\.[0-9]{1,10})?$')
    AND (terms->>'method'<>'annual_percent' OR (terms->>'basis'='entry_notional' AND terms->>'dayCount' IN ('360','365')))
    AND CASE WHEN jsonb_typeof(terms->'windows')='array' THEN
      (SELECT count(*)=jsonb_array_length(terms->'windows') AND count(*)>0
        AND count(*)=count(DISTINCT business_date) AND count(*)=count(DISTINCT cutoff)
        FROM vexel_live.financing_windows(terms)) ELSE false END,false)
$$;

CREATE FUNCTION vexel_live.validate_financing_activation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE spec jsonb;
BEGIN
  SELECT terms INTO spec FROM vexel_live.trading_versions WHERE id=NEW.version_id AND kind='specification';
  IF spec ? 'financing' AND spec->>'financing'<>'none' AND (
    NOT vexel_live.valid_financing(spec->'financing') OR (
      spec->'financing'->>'method'='annual_percent' AND spec->'financing'->>'currency' IS DISTINCT FROM spec->>'quoteCurrency'
    )
  ) THEN RAISE EXCEPTION 'Unsupported financing terms or calendar'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_financing_activation BEFORE INSERT ON vexel_live.trading_version_activations
FOR EACH ROW EXECUTE FUNCTION vexel_live.validate_financing_activation();

CREATE TABLE vexel_live.financing_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  specification_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  business_date date NOT NULL,
  cutoff timestamptz NOT NULL,
  days integer NOT NULL CHECK(days BETWEEN 1 AND 31),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(specification_id,business_date)
);
CREATE TABLE vexel_live.financing_accruals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid NOT NULL REFERENCES vexel_live.financing_batches,
  position_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES vexel_live.accounts,
  evidence jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(batch_id,position_id)
);
CREATE TABLE vexel_live.financing_postings (
  accrual_id uuid PRIMARY KEY REFERENCES vexel_live.financing_accruals,
  posted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE vexel_live.financing_failures (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_id uuid NOT NULL REFERENCES vexel_live.financing_batches,
  position_id uuid NOT NULL,
  reason text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX financing_failure_retry ON vexel_live.financing_failures(batch_id,position_id,occurred_at DESC);
CREATE INDEX financing_account_history ON vexel_live.financing_accruals(account_id,created_at DESC);
CREATE TABLE vexel_live.functional_financing_journals (
  accrual_id uuid PRIMARY KEY REFERENCES vexel_live.financing_postings,
  chart_id uuid NOT NULL,
  entity text NOT NULL,
  currency text NOT NULL,
  book text GENERATED ALWAYS AS ('broker'::text) STORED,
  debit text NOT NULL,
  credit text NOT NULL CHECK(credit<>debit),
  amount numeric NOT NULL CHECK(amount>0 AND amount<1e24),
  FOREIGN KEY(chart_id,entity,currency) REFERENCES vexel_live.charts(id,entity,currency),
  FOREIGN KEY(chart_id,book,debit) REFERENCES vexel_live.chart_accounts(chart_id,book,purpose),
  FOREIGN KEY(chart_id,book,credit) REFERENCES vexel_live.chart_accounts(chart_id,book,purpose)
);

-- Source of truth is the committed fill history at the cutoff, including positions
-- closed after the cutoff. Every financing input is derived from pinned records.
CREATE FUNCTION vexel_live.financing_evidence(batch uuid,target_position uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
  WITH original AS (
    SELECT b.*,s.instrument_id,s.effective_window,s.terms AS spec,s.terms->'financing' AS rule,
      o.account_id,m.currency,c.precision,first.price AS entry,
      (SELECT sum(f.delta) FROM vexel_live.fills f WHERE f.position_id=target_position AND f.executed_at<b.cutoff) AS quantity
    FROM vexel_live.financing_batches b
    JOIN vexel_live.trading_versions s ON s.id=b.specification_id AND s.kind='specification'
    JOIN vexel_live.fills first ON first.position_id=target_position AND first.version=1 AND first.specification_id=s.id
    JOIN vexel_live.orders o ON o.id=first.order_id
    JOIN vexel_live.account_books m ON m.account_id=o.account_id JOIN vexel_live.charts c ON c.id=m.chart_id
    WHERE b.id=batch AND first.executed_at<b.cutoff AND s.effective_window @> first.executed_at
      AND vexel_live.fixture_evidence_allowed()
  ), rated AS (
    SELECT *,CASE WHEN quantity>0 THEN (rule->>'longRate')::numeric ELSE (rule->>'shortRate')::numeric END AS rate
    FROM original WHERE quantity<>0 AND EXISTS (
      SELECT 1 FROM vexel_live.financing_windows(rule) w WHERE w.business_date=original.business_date
        AND w.cutoff=original.cutoff AND w.days=original.days)
  ), calculated AS (
    SELECT *,abs(quantity)*rate*days*CASE rule->>'method'
      WHEN 'cash_per_lot' THEN 1
      WHEN 'points' THEN (rule->>'pointValue')::numeric
      WHEN 'annual_percent' THEN entry*(spec->>'contractSize')::numeric*0.01 END AS numerator,
      CASE WHEN rule->>'method'='annual_percent' THEN (rule->>'dayCount')::numeric ELSE 1 END AS denominator,
      power(10::numeric,(rule->>'precision')::integer) AS scale
    FROM rated
  ), bounded AS (
    SELECT *,CASE WHEN numerator=0 THEN 0 ELSE sign(numerator)*least(
      greatest(abs(numerator),coalesce((rule->>'minCharge')::numeric*denominator,0)),
      coalesce((rule->>'maxCharge')::numeric*denominator,'Infinity'::numeric)
    ) END AS charge_numerator FROM calculated
  ), amounts AS (
    SELECT *,round(sign(charge_numerator)*(div(abs(charge_numerator)*scale,denominator)
      +CASE WHEN mod(abs(charge_numerator)*scale,denominator)*2>=denominator THEN 1 ELSE 0 END)/scale,
      (rule->>'precision')::integer) AS original_amount FROM bounded
  ), converted AS (
    SELECT *,vexel_live.convert_fx(specification_id,original_amount,rule->>'currency',currency,precision,cutoff) AS fx,
      vexel_live.functional_fx(specification_id,original_amount,rule->>'currency',cutoff) AS functional
    FROM amounts
  )
  SELECT jsonb_build_object('accountId',account_id,'instrumentId',instrument_id,'specificationId',specification_id,
    'quantity',trim_scale(quantity)::text,'days',days,'method',rule->>'method','rate',trim_scale(rate)::text,
    'entry',trim_scale(entry)::text,'contractSize',spec->>'contractSize',
    'originalNumerator',trim_scale(numerator)::text,'originalDenominator',trim_scale(denominator)::text,
    'boundedNumerator',trim_scale(charge_numerator)::text,
    'originalResidualNumerator',trim_scale(charge_numerator-original_amount*denominator)::text,
    'fx',fx,'functional',functional)
  FROM converted WHERE fx IS NOT NULL AND (NOT coalesce((spec->'fx') ? 'functionalCurrency',false) OR functional IS NOT NULL)
$$;

CREATE FUNCTION vexel_live.guard_financing() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT vexel_live.fixture_evidence_allowed() THEN RAISE EXCEPTION 'Financing is restricted to isolated staging'; END IF;
  IF TG_TABLE_NAME='financing_batches' THEN
    IF NEW.cutoff>clock_timestamp() OR NOT EXISTS (
      SELECT 1 FROM vexel_live.trading_versions s JOIN vexel_live.trading_version_activations a ON a.version_id=s.id
      CROSS JOIN LATERAL vexel_live.financing_windows(s.terms->'financing') w
      WHERE s.id=NEW.specification_id AND s.kind='specification' AND vexel_live.valid_financing(s.terms->'financing')
        AND (w.business_date,w.cutoff,w.days)=(NEW.business_date,NEW.cutoff,NEW.days)
    ) THEN RAISE EXCEPTION 'Batch is outside its approved financing schedule'; END IF;
  END IF;
  IF TG_TABLE_NAME='financing_accruals' THEN
    IF NEW.evidence IS DISTINCT FROM vexel_live.financing_evidence(NEW.batch_id,NEW.position_id)
      OR NEW.account_id::text<>NEW.evidence->>'accountId'
    THEN RAISE EXCEPTION 'Financing accrual evidence mismatch'; END IF;
  END IF;
  RETURN NEW;
END;
$$;

DO $$ DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['financing_batches','financing_accruals','financing_postings','financing_failures','functional_financing_journals'] LOOP
    EXECUTE format('CREATE TRIGGER fixture_boundary BEFORE INSERT ON vexel_live.%I
      FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_financing()',relation);
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.%I
      FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change()',relation);
    EXECUTE format('REVOKE ALL ON vexel_live.%I FROM PUBLIC',relation);
  END LOOP;
END $$;

CREATE FUNCTION vexel_live.financing_lines(value numeric)
RETURNS TABLE(book text,debit text,credit text,amount numeric) LANGUAGE sql IMMUTABLE AS $$
  SELECT 'customer',CASE WHEN value>0 THEN 'cash_control' ELSE 'customer_liability' END,
    CASE WHEN value>0 THEN 'customer_liability' ELSE 'cash_control' END,trim_scale(abs(value)) WHERE value<>0
  UNION ALL
  SELECT 'broker',CASE WHEN value>0 THEN 'financing_expense' ELSE 'broker_control' END,
    CASE WHEN value>0 THEN 'broker_control' ELSE 'financing_income' END,trim_scale(abs(value)) WHERE value<>0
$$;

CREATE FUNCTION vexel_live.functional_financing_line(accrual uuid,evidence jsonb)
RETURNS TABLE(chart_id uuid,entity text,currency text,debit text,credit text,amount numeric) LANGUAGE sql STABLE AS $$
  SELECT c.id,c.entity,c.currency,l.debit,l.credit,l.amount
  FROM vexel_live.financing_accruals a JOIN vexel_live.financing_batches b ON b.id=a.batch_id
  JOIN vexel_live.accounts account ON account.id=a.account_id
  JOIN vexel_live.charts c ON c.entity=account.legal_entity AND c.currency=evidence->'functional'->>'currency'
    AND c.active_window @> b.cutoff AND c.precision=(evidence->'functional'->>'precision')::integer
  CROSS JOIN LATERAL vexel_live.financing_lines((evidence->'functional'->>'amount')::numeric) l
  WHERE a.id=accrual AND l.book='broker'
$$;
CREATE FUNCTION vexel_live.guard_functional_financing_journal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM vexel_live.financing_accruals a
    CROSS JOIN LATERAL vexel_live.functional_financing_line(a.id,a.evidence) l
    WHERE a.id=NEW.accrual_id AND (l.chart_id,l.entity,l.currency,l.debit,l.credit,l.amount)
      =(NEW.chart_id,NEW.entity,NEW.currency,NEW.debit,NEW.credit,NEW.amount)
  ) THEN RAISE EXCEPTION 'Functional financing posting does not match its accrual'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER verify_functional_financing BEFORE INSERT ON vexel_live.functional_financing_journals
FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_functional_financing_journal();

CREATE FUNCTION vexel_live.guard_financing_journal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT vexel_live.fixture_evidence_allowed() OR NOT EXISTS (
    SELECT 1 FROM vexel_live.financing_accruals a
      JOIN vexel_live.financing_postings p ON p.accrual_id=a.id
      CROSS JOIN LATERAL vexel_live.financing_lines((a.evidence->'fx'->>'amount')::numeric) l
    WHERE a.id=NEW.event_id AND a.account_id=NEW.account_id AND a.evidence->'fx'->>'currency'=NEW.currency
      AND (l.book,l.debit,l.credit,l.amount)=(NEW.book,NEW.debit,NEW.credit,NEW.amount)
  ) THEN RAISE EXCEPTION 'Financing journal does not match its accrual'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER verify_financing_journal BEFORE INSERT ON vexel_live.journals
FOR EACH ROW WHEN (NEW.kind='financing') EXECUTE FUNCTION vexel_live.guard_financing_journal();

CREATE FUNCTION vexel_live.check_financing_commit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vexel_live.terminal_events WHERE kind='financing' AND source_id=NEW.accrual_id)
    OR EXISTS (
      SELECT l.* FROM vexel_live.financing_accruals a
        CROSS JOIN LATERAL vexel_live.financing_lines((a.evidence->'fx'->>'amount')::numeric) l WHERE a.id=NEW.accrual_id
      EXCEPT ALL SELECT book,debit,credit,amount FROM vexel_live.journals WHERE kind='financing' AND event_id=NEW.accrual_id
    ) OR EXISTS (
      SELECT 1 FROM vexel_live.financing_accruals a WHERE a.id=NEW.accrual_id
        AND (a.evidence->'functional'->>'amount')::numeric<>0
        AND (SELECT count(*) FROM vexel_live.functional_financing_line(a.id,a.evidence))<>1
    ) OR EXISTS (
      SELECT l.* FROM vexel_live.financing_accruals a
        CROSS JOIN LATERAL vexel_live.functional_financing_line(a.id,a.evidence) l WHERE a.id=NEW.accrual_id
      EXCEPT ALL SELECT chart_id,entity,currency,debit,credit,amount
        FROM vexel_live.functional_financing_journals WHERE accrual_id=NEW.accrual_id
    ) THEN RAISE EXCEPTION 'Incomplete financing accounting or outbox'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER complete_financing AFTER INSERT ON vexel_live.financing_postings
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vexel_live.check_financing_commit();
