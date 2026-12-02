CREATE OR REPLACE FUNCTION vexel_live.account_original_commission(account uuid,spec jsonb,currency text,lots numeric,price numeric)
RETURNS numeric LANGUAGE plpgsql STABLE AS $$
DECLARE charge jsonb;
BEGIN
  charge:=vexel_live.account_commission_terms(account,spec);
  IF charge IS NOT DISTINCT FROM spec->'commission' THEN RETURN vexel_live.original_commission(spec,lots,price); END IF;
  IF NOT vexel_live.fixture_evidence_allowed() OR (NOT spec ? 'fx' AND charge->>'currency' IS DISTINCT FROM currency)
    OR (charge->>'method'='percent_notional' AND spec->>'method' IS DISTINCT FROM 'linear') THEN RETURN NULL; END IF;
  IF spec->'fx' ? 'exposure' AND NOT EXISTS (
    SELECT 1 FROM vexel_live.staging_account_configurations c JOIN vexel_live.trading_versions p ON p.id=c.policy_id
    WHERE c.account_id=account AND p.terms->>'deferredCommission'='receivable_v1'
  ) THEN RETURN NULL; END IF;
  RETURN vexel_live.original_commission(spec||jsonb_build_object('commission',charge),lots,price);
END $$;

CREATE OR REPLACE FUNCTION vexel_live.fx_recognition(fill uuid)
RETURNS TABLE(id uuid,source_journal bigint,account_id uuid,specification_id uuid,currency text,original numeric,
  carrying numeric,recognition jsonb,recognized_at timestamptz) LANGUAGE sql STABLE AS $$
  SELECT f.id,j.id,o.account_id,s.id,fx.evidence->>'sourceCurrency',original.fee,abs((fx.evidence->>'amount')::numeric),fx.evidence,f.fx_at
  FROM vexel_live.fills f JOIN vexel_live.orders o ON o.id=f.order_id
  JOIN vexel_live.accounts a ON a.id=o.account_id
  JOIN vexel_live.trading_versions s ON s.id=f.specification_id
  JOIN vexel_live.journals j ON j.event_id=f.id AND j.kind='functional_commission' AND j.book='broker'
  CROSS JOIN LATERAL (SELECT vexel_live.account_original_commission(a.id,s.terms,a.currency,abs((o.request->>'lots')::numeric),
    (o.request->>'price')::numeric) AS fee,
    vexel_live.account_commission_terms(a.id,s.terms)->>'currency' AS currency) original
  CROSS JOIN LATERAL (SELECT vexel_live.functional_fx(s.id,-original.fee,original.currency,f.fx_at) AS evidence) fx
  WHERE f.id=fill AND s.terms->'fx' @> '{"exposure":"deferred_commission_test_receivable_v1"}'
    AND fx.evidence->>'sourceCurrency'<>fx.evidence->>'currency' AND (fx.evidence->>'amount')::numeric<0
    AND vexel_live.fixture_evidence_allowed()
$$;
