-- Policy-approved reporting translation. Account journals still settle in account currency.
CREATE FUNCTION vexel_live.functional_fx(specification uuid, source_amount numeric, src text, cutoff timestamptz)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT vexel_live.convert_fx(specification,source_amount,src,v.terms->'fx'->>'functionalCurrency',
    CASE WHEN v.terms->'fx'->>'functionalPrecision' ~ '^(10|[0-9])$'
      THEN (v.terms->'fx'->>'functionalPrecision')::integer END,cutoff)
  FROM vexel_live.trading_versions v WHERE v.id=specification AND v.kind='specification'
    AND v.terms->'fx'->>'functionalPrecision' ~ '^(10|[0-9])$'
$$;
