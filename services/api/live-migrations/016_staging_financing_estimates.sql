-- Shared exact formula for both the approved rollover evidence and a read-only estimate.
CREATE FUNCTION vexel_live.financing_amount(rule jsonb,quantity numeric,entry numeric,contract_size numeric,days integer)
RETURNS TABLE(rate numeric,numerator numeric,denominator numeric,charge_numerator numeric,original_amount numeric)
LANGUAGE sql IMMUTABLE AS $$
  WITH inputs AS (
    SELECT CASE WHEN quantity>0 THEN (rule->>'longRate')::numeric ELSE (rule->>'shortRate')::numeric END AS rate,
      CASE rule->>'method' WHEN 'cash_per_lot' THEN 1 WHEN 'points' THEN (rule->>'pointValue')::numeric
        WHEN 'annual_percent' THEN entry*contract_size*0.01 END AS basis,
      CASE WHEN rule->>'method'='annual_percent' THEN (rule->>'dayCount')::numeric ELSE 1 END AS denominator,
      power(10::numeric,(rule->>'precision')::integer) AS scale
  ), calculated AS (
    SELECT *,abs(quantity)*rate*days*basis AS numerator FROM inputs
  ), bounded AS (
    SELECT *,CASE WHEN numerator=0 THEN 0 ELSE sign(numerator)*least(
      greatest(abs(numerator),coalesce((rule->>'minCharge')::numeric*denominator,0)),
      coalesce((rule->>'maxCharge')::numeric*denominator,'Infinity'::numeric)
    ) END AS charge_numerator FROM calculated
  )
  SELECT rate,numerator,denominator,charge_numerator,round(sign(charge_numerator)*(div(abs(charge_numerator)*scale,denominator)
    +CASE WHEN mod(abs(charge_numerator)*scale,denominator)*2>=denominator THEN 1 ELSE 0 END)/scale,
    (rule->>'precision')::integer)
  FROM bounded
$$;

CREATE OR REPLACE FUNCTION vexel_live.financing_evidence(batch uuid,target_position uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
  WITH original AS (
    SELECT b.*,s.instrument_id,s.terms AS spec,s.terms->'financing' AS rule,
      o.account_id,m.currency,c.precision,first.price AS entry,
      (SELECT sum(f.delta) FROM vexel_live.fills f WHERE f.position_id=target_position AND f.executed_at<b.cutoff) AS quantity
    FROM vexel_live.financing_batches b
    JOIN vexel_live.trading_versions s ON s.id=b.specification_id AND s.kind='specification'
    JOIN vexel_live.fills first ON first.position_id=target_position AND first.version=1 AND first.specification_id=s.id
    JOIN vexel_live.orders o ON o.id=first.order_id
    JOIN vexel_live.account_books m ON m.account_id=o.account_id JOIN vexel_live.charts c ON c.id=m.chart_id
    WHERE b.id=batch AND first.executed_at<b.cutoff AND s.effective_window @> first.executed_at
      AND vexel_live.fixture_evidence_allowed()
  ), amounts AS (
    SELECT o.*,a.* FROM original o CROSS JOIN LATERAL vexel_live.financing_amount(rule,quantity,entry,
      (spec->>'contractSize')::numeric,days) a
    WHERE quantity<>0 AND EXISTS (
      SELECT 1 FROM vexel_live.financing_windows(rule) w WHERE (w.business_date,w.cutoff,w.days)=(o.business_date,o.cutoff,o.days)
    )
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
