CREATE FUNCTION vexel_live.account_margin_requirement(account uuid,specification uuid,risk jsonb,lots numeric,
  currency text,digits integer,cutoff timestamptz,price numeric) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE
  product record;
  spec jsonb;
  floor_margin jsonb;
  notional numeric;
  initial numeric;
  maintenance numeric;
  fraction numeric;
  fx jsonb;
  numerator numeric;
  denominator numeric;
  scale numeric;
BEGIN
  floor_margin:=vexel_live.margin_requirement(specification,risk,lots,currency,digits,cutoff);
  IF floor_margin IS NULL THEN RETURN NULL; END IF;
  SELECT c.leverage,c.policy_id,p.terms INTO product FROM vexel_live.staging_account_configurations c
    JOIN vexel_live.trading_versions p ON p.id=c.policy_id WHERE c.account_id=account;
  IF NOT FOUND OR product.terms->>'marginModel' IS DISTINCT FROM 'notional_v1' THEN RETURN floor_margin; END IF;
  IF NOT vexel_live.fixture_evidence_allowed() OR price IS NULL OR price<=0
    OR coalesce(risk->>'maxProductLeverage','') !~ '^[1-9][0-9]{0,8}$'
    OR product.leverage>(risk->>'maxProductLeverage')::integer
    OR coalesce(product.terms->>'maintenanceFraction','') !~ '^(0\.[0-9]{1,8}|1)$' THEN RETURN NULL; END IF;
  SELECT terms INTO spec FROM vexel_live.trading_versions WHERE id=specification;
  IF spec->>'method' IS DISTINCT FROM 'linear' OR coalesce(spec->>'quoteCurrency','') !~ '^[A-Z]{3}$' THEN RETURN NULL; END IF;
  fraction:=(product.terms->>'maintenanceFraction')::numeric;
  IF fraction<=0 THEN RETURN NULL; END IF;
  notional:=price*lots*vexel_live.contract_multiplier(spec);
  fx:=vexel_live.convert_fx(specification,-notional,spec->>'quoteCurrency',currency,digits,cutoff);
  IF fx IS NULL THEN RETURN NULL; END IF;
  scale:=power(10::numeric,digits);
  numerator:=abs((fx->>'numerator')::numeric)*scale;
  denominator:=(fx->>'denominator')::numeric*product.leverage;
  initial:=(div(numerator,denominator)+CASE WHEN mod(numerator,denominator)>0 THEN 1 ELSE 0 END)/scale;
  numerator:=numerator*fraction;
  maintenance:=(div(numerator,denominator)+CASE WHEN mod(numerator,denominator)>0 THEN 1 ELSE 0 END)/scale;
  RETURN jsonb_build_object('mode','product_notional_v1','productPolicyId',product.policy_id,
    'leverage',product.leverage,'price',trim_scale(price)::text,'notionalFx',fx,'floor',floor_margin,
    'initial',trim_scale(greatest((floor_margin->>'initial')::numeric,initial))::text,
    'maintenance',trim_scale(greatest(coalesce((floor_margin->>'maintenance')::numeric,0),maintenance))::text);
END $$;

CREATE OR REPLACE VIEW vexel_live.pending_margin_reservations AS
SELECT i.id AS instruction_id,i.account_id,i.instrument_id,i.risk_policy_id,(i.terms->>'lots')::numeric AS lots,
  CASE WHEN r.terms ? 'margin' OR i.terms ? 'productMargin' THEN (i.terms->>'reservedMargin')::numeric
    ELSE round((i.terms->>'lots')::numeric*(r.terms->>'marginPerLot')::numeric,c.precision) END AS amount
FROM vexel_live.staging_instructions i
JOIN vexel_live.trading_versions r ON r.id=i.risk_policy_id AND r.kind='risk'
JOIN vexel_live.account_books b ON b.account_id=i.account_id JOIN vexel_live.charts c ON c.id=b.chart_id
WHERE i.kind<>'protection' AND i.state IN ('working','armed') AND r.terms->>'pendingMargin'='reserve_fixed_v1';

CREATE FUNCTION vexel_live.account_original_commission(account uuid,spec jsonb,currency text,lots numeric,price numeric)
RETURNS numeric LANGUAGE plpgsql STABLE AS $$
DECLARE charge jsonb;
BEGIN
  SELECT p.terms->'commission' INTO charge FROM vexel_live.staging_account_configurations c
    JOIN vexel_live.trading_versions p ON p.id=c.policy_id WHERE c.account_id=account;
  IF charge IS NULL THEN RETURN vexel_live.original_commission(spec,lots,price); END IF;
  -- Staging product overrides post in account currency. Existing instrument FX schedules remain independent.
  IF NOT vexel_live.fixture_evidence_allowed() OR spec ? 'fx' OR charge->>'currency' IS DISTINCT FROM currency
    OR (charge->>'method'='percent_notional' AND spec->>'method' IS DISTINCT FROM 'linear') THEN RETURN NULL; END IF;
  RETURN vexel_live.original_commission(spec||jsonb_build_object('commission',charge),lots,price);
END $$;

CREATE TABLE vexel_live.staging_customer_jurisdictions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES vexel_live.identities,
  jurisdiction text NOT NULL CHECK (jurisdiction ~ '^[A-Z]{2}$'),
  reviewer uuid NOT NULL,
  reviewer_role text GENERATED ALWAYS AS ('compliance_reviewer'::text) STORED,
  evidence_reference text NOT NULL CHECK (length(btrim(evidence_reference)) BETWEEN 5 AND 255),
  valid_until timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (valid_until>recorded_at),
  FOREIGN KEY(reviewer,reviewer_role) REFERENCES vexel_live.identities(id,role)
);
CREATE INDEX staging_customer_jurisdiction_latest ON vexel_live.staging_customer_jurisdictions(customer_id,id DESC);
REVOKE ALL ON vexel_live.staging_customer_jurisdictions FROM PUBLIC;
CREATE TRIGGER immutable_customer_jurisdiction BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.staging_customer_jurisdictions
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();
