CREATE TABLE vexel_live.staging_leverage_requests (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES vexel_live.staging_account_configurations(account_id),
  requester uuid NOT NULL REFERENCES vexel_live.identities,
  request_key uuid NOT NULL,
  from_leverage integer NOT NULL CHECK(from_leverage>0),
  to_leverage integer NOT NULL CHECK(to_leverage>0 AND from_leverage<>to_leverage),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  CHECK(expires_at>requested_at),
  UNIQUE(account_id,request_key)
);

CREATE TABLE vexel_live.staging_leverage_decisions (
  request_id uuid PRIMARY KEY REFERENCES vexel_live.staging_leverage_requests,
  actor uuid NOT NULL,
  role text NOT NULL CHECK(role IN ('finance','customer')),
  status text NOT NULL CHECK((role='finance' AND status IN ('approved','rejected')) OR (role='customer' AND status='cancelled')),
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 255),
  evidence jsonb NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(actor,role) REFERENCES vexel_live.identities(id,role)
);

CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.staging_leverage_requests
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.staging_leverage_decisions
FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();

CREATE FUNCTION vexel_live.guard_staging_leverage_decision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  proposal vexel_live.staging_leverage_requests%ROWTYPE;
BEGIN
  SELECT * INTO STRICT proposal FROM vexel_live.staging_leverage_requests WHERE id=NEW.request_id;
  NEW.decided_at:=clock_timestamp();
  IF NOT vexel_live.fixture_evidence_allowed() OR proposal.expires_at<=NEW.decided_at
    OR (NEW.role='finance' AND NEW.actor=proposal.requester)
    OR (NEW.role='customer' AND NEW.actor<>proposal.requester)
  THEN RAISE EXCEPTION 'Invalid staging leverage decision'; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER guard_decision BEFORE INSERT ON vexel_live.staging_leverage_decisions
FOR EACH ROW EXECUTE FUNCTION vexel_live.guard_staging_leverage_decision();

CREATE FUNCTION vexel_live.current_product_leverage(account uuid,cutoff timestamptz) RETURNS integer
LANGUAGE sql STABLE AS $$
  SELECT coalesce((
    SELECT r.to_leverage FROM vexel_live.staging_leverage_requests r
    JOIN vexel_live.staging_leverage_decisions d ON d.request_id=r.id AND d.status='approved'
    WHERE r.account_id=c.account_id AND d.decided_at<=cutoff
    ORDER BY d.decided_at DESC,r.id DESC LIMIT 1),c.leverage)
  FROM vexel_live.staging_account_configurations c WHERE c.account_id=account
$$;

CREATE OR REPLACE FUNCTION vexel_live.account_margin_requirement(account uuid,specification uuid,risk jsonb,lots numeric,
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
  SELECT vexel_live.current_product_leverage(account,cutoff) AS leverage,c.policy_id,p.terms INTO product FROM vexel_live.staging_account_configurations c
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


