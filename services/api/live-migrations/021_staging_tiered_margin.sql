ALTER TABLE vexel_live.fills ADD COLUMN margin_at timestamptz;
ALTER TABLE vexel_live.fills ADD COLUMN margin_evidence jsonb;
ALTER TABLE vexel_live.fills ADD CHECK ((margin_at IS NULL)=(margin_evidence IS NULL));
ALTER TABLE vexel_live.staging_risk_events DROP CONSTRAINT staging_risk_events_status_check;
ALTER TABLE vexel_live.staging_risk_events ADD CHECK(status IN
  ('healthy','margin_call','stop_out_eligible','valuation_unavailable','maintenance_breach'));

-- Bands are marginal per-lot amounts, in the explicitly approved margin currency.
-- The final band is unbounded. Legacy policies retain fixed account-currency margin.
CREATE FUNCTION vexel_live.margin_requirement(specification uuid,risk jsonb,lots numeric,
  account_currency text,digits integer,cutoff timestamptz) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE
  rule jsonb:=risk->'margin';
  band jsonb;
  ceiling_lots numeric;
  lower_lots numeric:=0;
  slice numeric;
  initial_rate numeric;
  maintenance_rate numeric;
  initial numeric:=0;
  maintenance numeric:=0;
  final_band boolean:=false;
  initial_fx jsonb;
  maintenance_fx jsonb;
  currency text;
BEGIN
  IF lots IS NULL OR lots<0 OR cutoff IS NULL THEN RETURN NULL; END IF;
  IF rule IS NULL THEN
    IF coalesce(risk->>'marginPerLot','') !~ '^[0-9]{1,16}(\.[0-9]{1,8})?$' THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('initial',trim_scale(round(lots*(risk->>'marginPerLot')::numeric,digits))::text,
      'mode','fixed');
  END IF;
  currency:=rule->>'currency';
  IF rule->>'mode' IS DISTINCT FROM 'tiered_lots_v1' OR rule->>'scope' IS DISTINCT FROM 'position'
    OR coalesce(currency,'') !~ '^[A-Z]{3}$'
    OR jsonb_typeof(rule->'bands') IS DISTINCT FROM 'array' THEN RETURN NULL; END IF;
  IF jsonb_array_length(rule->'bands') NOT BETWEEN 1 AND 32 THEN RETURN NULL; END IF;
  FOR band IN SELECT value FROM jsonb_array_elements(rule->'bands') LOOP
    IF final_band OR jsonb_typeof(band) IS DISTINCT FROM 'object'
      OR coalesce(band->>'initial','') !~ '^[0-9]{1,16}(\.[0-9]{1,8})?$'
      OR coalesce(band->>'maintenance','') !~ '^[0-9]{1,16}(\.[0-9]{1,8})?$'
      OR NOT band ? 'upTo' THEN RETURN NULL; END IF;
    initial_rate:=(band->>'initial')::numeric;
    maintenance_rate:=(band->>'maintenance')::numeric;
    IF initial_rate<=0 OR maintenance_rate<=0 OR maintenance_rate>initial_rate THEN RETURN NULL; END IF;
    IF band->'upTo'='null'::jsonb THEN final_band:=true; ceiling_lots:=greatest(lots,lower_lots);
    ELSIF band->>'upTo' ~ '^[0-9]{1,16}(\.[0-9]{1,8})?$' THEN
      ceiling_lots:=(band->>'upTo')::numeric;
      IF ceiling_lots<=lower_lots THEN RETURN NULL; END IF;
    ELSE RETURN NULL; END IF;
    slice:=greatest(0,least(lots,ceiling_lots)-lower_lots);
    initial:=initial+slice*initial_rate;
    maintenance:=maintenance+slice*maintenance_rate;
    lower_lots:=ceiling_lots;
  END LOOP;
  IF NOT final_band THEN RETURN NULL; END IF;
  initial_fx:=vexel_live.convert_fx(specification,-initial,currency,account_currency,digits,cutoff);
  maintenance_fx:=vexel_live.convert_fx(specification,-maintenance,currency,account_currency,digits,cutoff);
  IF initial_fx IS NULL OR maintenance_fx IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('initial',trim_scale(abs((initial_fx->>'amount')::numeric))::text,
    'maintenance',trim_scale(abs((maintenance_fx->>'amount')::numeric))::text,'mode','tiered_lots_v1',
    'initialFx',initial_fx,'maintenanceFx',maintenance_fx);
END $$;

CREATE OR REPLACE VIEW vexel_live.pending_margin_reservations AS
SELECT i.id AS instruction_id,i.account_id,i.instrument_id,i.risk_policy_id,
  (i.terms->>'lots')::numeric AS lots,
  CASE WHEN r.terms ? 'margin' THEN (i.terms->>'reservedMargin')::numeric
    ELSE round((i.terms->>'lots')::numeric*(r.terms->>'marginPerLot')::numeric,c.precision) END AS amount
FROM vexel_live.staging_instructions i
JOIN vexel_live.trading_versions r ON r.id=i.risk_policy_id AND r.kind='risk'
JOIN vexel_live.account_books b ON b.account_id=i.account_id JOIN vexel_live.charts c ON c.id=b.chart_id
WHERE i.kind<>'protection' AND i.state IN ('working','armed')
  AND r.terms->>'pendingMargin'='reserve_fixed_v1';

-- Append the new evidence fields to the established position projection.
CREATE OR REPLACE VIEW vexel_live.positions AS
SELECT DISTINCT ON (f.position_id)
  f.id,f.order_id,f.position_id,f.version,f.specification_id,f.entitlement_id,f.execution_policy_id,
  f.risk_policy_id,f.price,f.delta,f.remaining,f.margin,f.pnl,f.commission,f.executed_at,
  o.account_id,o.instrument_id,f.margin_at,f.margin_evidence
FROM vexel_live.fills f JOIN vexel_live.orders o ON o.id=f.order_id ORDER BY f.position_id,f.version DESC;
