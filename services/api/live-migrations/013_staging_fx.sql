CREATE TABLE vexel_live.fx_observations (
  id uuid PRIMARY KEY,
  entitlement_id uuid NOT NULL REFERENCES vexel_live.trading_versions,
  provider text NOT NULL,
  provider_symbol text NOT NULL,
  observation_id text NOT NULL,
  sequence bigint CHECK(sequence>0),
  base text NOT NULL CHECK(base~'^[A-Z]{3}$'),
  quote text NOT NULL CHECK(quote~'^[A-Z]{3}$' AND quote<>base),
  bid numeric NOT NULL CHECK(bid>0 AND bid<1e20 AND scale(bid)<=18),
  ask numeric NOT NULL CHECK(ask>=bid AND ask<1e20 AND scale(ask)<=18),
  source_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  provenance text NOT NULL CHECK(provenance='test_fixture'),
  UNIQUE(provider,provider_symbol,observation_id),
  UNIQUE(provider,provider_symbol,sequence)
);
CREATE INDEX fx_pair_lookup ON vexel_live.fx_observations(base,quote,provider,source_at DESC);

CREATE FUNCTION vexel_live.guard_fx_observation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(84261,13);
  NEW.received_at:=clock_timestamp();
  IF NOT vexel_live.fixture_evidence_allowed() OR NEW.source_at>NEW.received_at OR NOT EXISTS (
    SELECT 1 FROM vexel_live.effective_trading_versions t WHERE t.id=NEW.entitlement_id AND t.kind='test_entitlement'
      AND t.terms @> '{"accountingFx":true}' AND t.terms->>'provider'=NEW.provider
      AND t.terms->>'providerSymbol'=NEW.provider_symbol AND t.terms->>'baseCurrency'=NEW.base
      AND t.terms->>'quoteCurrency'=NEW.quote AND t.effective_window @> NEW.source_at
  ) THEN RAISE EXCEPTION 'Isolated FX observation entitlement unavailable'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_fx_observation BEFORE INSERT ON vexel_live.fx_observations
FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_fx_observation();
CREATE TRIGGER notify_fx_observation AFTER INSERT ON vexel_live.fx_observations
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.notify_terminal_event();
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.fx_observations
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();
REVOKE ALL ON vexel_live.fx_observations FROM PUBLIC;

ALTER TABLE vexel_live.fills ADD COLUMN fx_evidence jsonb;
ALTER TABLE vexel_live.fills ADD COLUMN fx_at timestamptz;
ALTER TABLE vexel_live.fills ADD CHECK ((fx_evidence IS NULL)=(fx_at IS NULL));

CREATE FUNCTION vexel_live.guard_fill_fx() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.fx_at IS NOT NULL) IS DISTINCT FROM (
    SELECT terms ? 'fx' FROM vexel_live.trading_versions WHERE id=NEW.specification_id
  ) OR (NEW.fx_at IS NOT NULL AND (
    NEW.fx_at>NEW.executed_at OR NOT EXISTS (
      SELECT 1 FROM vexel_live.orders o JOIN vexel_live.quotes q ON q.id=o.quote_id
      JOIN vexel_live.accounts a ON a.id=o.account_id
      WHERE o.id=NEW.order_id AND q.received_at<=NEW.fx_at
        AND NEW.fx_evidence->'pnl'->>'currency'=a.currency
        AND NEW.fx_evidence->'commission'->>'currency'=a.currency
        AND (NEW.fx_evidence->'pnl'->>'amount')::numeric=NEW.pnl
        AND -(NEW.fx_evidence->'commission'->>'amount')::numeric=NEW.commission
    )
  )) THEN RAISE EXCEPTION 'Fill FX evidence is incomplete'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER verify_fill_fx BEFORE INSERT ON vexel_live.fills
FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_fill_fx();

-- Resolve only effective test evidence at the original decision cutoff. Reconciliation calls
-- this with independently reconstructed source amounts and compares the entire evidence object.
CREATE FUNCTION vexel_live.convert_fx(specification uuid, source_amount numeric, src text, dst text,
  digits integer, cutoff timestamptz) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE
  policy jsonb;
  path text[];
  path_candidate text[];
  i integer;
  observation record;
  legs jsonb;
  numerator numeric;
  denominator numeric;
  factor numeric;
  scale_factor numeric;
  minor numeric;
  remainder numeric;
  converted numeric;
  max_age integer;
BEGIN
  SELECT terms->'fx' INTO policy FROM vexel_live.trading_versions WHERE id=specification AND kind='specification';
  IF src IS NULL OR dst IS NULL OR src!~'^[A-Z]{3}$' OR dst!~'^[A-Z]{3}$' OR digits NOT BETWEEN 0 AND 10
    OR NOT vexel_live.fixture_evidence_allowed() OR source_amount IS NULL OR cutoff IS NULL THEN RETURN NULL; END IF;
  IF src<>dst THEN
    IF policy IS NULL OR NOT (policy @> '{"selection":"direct_then_ordered_bridge","side":"signed_liquidation"}')
      OR jsonb_typeof(policy->'providers') IS DISTINCT FROM 'array'
      OR jsonb_typeof(policy->'bridges') IS DISTINCT FROM 'array'
      OR coalesce(policy->>'maxAgeMs','') !~ '^[1-9][0-9]{0,8}$'
    THEN RETURN NULL; END IF;
    max_age:=(policy->>'maxAgeMs')::integer;
  END IF;
  FOR path_candidate IN
    SELECT candidate FROM (
      SELECT ARRAY[src,dst] AS candidate,0::bigint AS priority
      UNION ALL
      SELECT ARRAY[src,b,dst],priority
      FROM jsonb_array_elements_text(CASE WHEN src<>dst THEN policy->'bridges' ELSE '[]' END)
        WITH ORDINALITY AS bridge(b,priority)
      WHERE b~'^[A-Z]{3}$' AND b NOT IN (src,dst)
    ) paths ORDER BY priority
  LOOP
    path:=path_candidate;
    numerator:=source_amount;
    denominator:=1;
    legs:='[]';
    IF src<>dst THEN
      FOR i IN 1..cardinality(path)-1 LOOP
        SELECT f.*,f.base<>path[i] AS inverse INTO observation
        FROM vexel_live.fx_observations f
        JOIN vexel_live.trading_versions t ON t.id=f.entitlement_id
        JOIN vexel_live.trading_version_activations a ON a.version_id=t.id
        JOIN LATERAL (SELECT min(priority) AS rank FROM jsonb_array_elements_text(policy->'providers')
          WITH ORDINALITY AS p(name,priority) WHERE p.name=f.provider) p ON p.rank IS NOT NULL
        WHERE ((f.base=path[i] AND f.quote=path[i+1]) OR (f.quote=path[i] AND f.base=path[i+1]))
          AND t.kind='test_entitlement' AND t.terms @> '{"accountingFx":true}'
          AND t.effective_window @> cutoff AND a.activated_at<=cutoff
          AND NOT EXISTS(SELECT 1 FROM vexel_live.trading_version_retirements r WHERE r.version_id=t.id AND r.retired_at<=cutoff)
          AND f.received_at<=cutoff AND f.source_at<=cutoff AND f.source_at>cutoff-max_age*interval '1 millisecond'
        ORDER BY p.rank,(f.base<>path[i]),f.source_at DESC,f.sequence DESC NULLS LAST,f.id LIMIT 1;
        IF NOT FOUND THEN EXIT; END IF;
        factor:=CASE WHEN (source_amount<0)=observation.inverse THEN observation.bid ELSE observation.ask END;
        IF observation.inverse THEN denominator:=denominator*factor; ELSE numerator:=numerator*factor; END IF;
        legs:=legs||jsonb_build_array(to_jsonb(observation)||jsonb_build_object(
          'bid',observation.bid::text,'ask',observation.ask::text,'sequence',observation.sequence::text,
          'source_at',to_char(observation.source_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'received_at',to_char(observation.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'side',CASE WHEN (source_amount<0)=observation.inverse THEN 'bid' ELSE 'ask' END,'rate',trim_scale(factor)::text));
      END LOOP;
      IF jsonb_array_length(legs)<>cardinality(path)-1 THEN CONTINUE; END IF;
    ELSE
      path:=ARRAY[src];
    END IF;
    scale_factor:=power(10::numeric,digits);
    minor:=div(abs(numerator)*scale_factor,denominator);
    remainder:=mod(abs(numerator)*scale_factor,denominator);
    IF remainder*2>=denominator THEN minor:=minor+1; END IF;
    converted:=round(sign(numerator)*minor/scale_factor,digits);
    RETURN jsonb_build_object('sourceAmount',trim_scale(source_amount)::text,'sourceCurrency',src,'currency',dst,
      'amount',trim_scale(converted)::text,'precision',digits,'rounding','half_away_from_zero',
      'path',path,'legs',legs,'policyVersion',specification,'selection','direct_then_ordered_bridge',
      'numerator',trim_scale(numerator)::text,'denominator',trim_scale(denominator)::text,
      'residualNumerator',trim_scale(numerator-converted*denominator)::text);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE FUNCTION vexel_live.original_commission(spec jsonb,lots numeric,fill_price numeric)
RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN NOT spec ? 'commission' THEN lots*(spec->>'commissionPerLot')::numeric
    WHEN coalesce(spec->'commission'->>'amount','') ~ '^[0-9]{1,16}(\.[0-9]{1,10})?$'
    THEN (spec->'commission'->>'amount')::numeric*CASE spec->'commission'->>'method'
      WHEN 'per_lot' THEN lots
      WHEN 'fixed' THEN 1
      WHEN 'percent_notional' THEN CASE WHEN spec->>'quoteCurrency'=spec->'commission'->>'currency'
        THEN lots*fill_price*(spec->>'contractSize')::numeric*0.01 END
    END
  END
$$;
