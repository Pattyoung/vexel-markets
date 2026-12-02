CREATE FUNCTION vexel_live.product_concentration_policy(target uuid,cutoff timestamptz)
RETURNS TABLE(policy_id uuid,limits jsonb,currency text,digits integer) LANGUAGE sql STABLE AS $$
  SELECT p.id,p.terms->'concentration',b.currency,c.precision
  FROM vexel_live.staging_account_configurations a
  JOIN vexel_live.trading_versions p ON p.id=a.policy_id
  JOIN vexel_live.trading_version_activations v ON v.version_id=p.id
  JOIN vexel_live.account_books b ON b.account_id=a.account_id
  JOIN vexel_live.charts c ON c.id=b.chart_id
  WHERE a.account_id=target AND p.terms ? 'concentration' AND p.effective_window @> cutoff
    AND v.activated_at<=cutoff AND vexel_live.fixture_evidence_allowed()
    AND NOT EXISTS(SELECT 1 FROM vexel_live.trading_version_retirements r WHERE r.version_id=p.id AND r.retired_at<=cutoff)
$$;

CREATE FUNCTION vexel_live.product_concentration_conversion(specification uuid,mark uuid,quantity numeric,is_open boolean,
  account_currency text,digits integer,cutoff timestamptz,price_floor numeric) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT vexel_live.convert_fx(s.id,-abs(quantity)*vexel_live.contract_multiplier(s.terms)*
    greatest(CASE WHEN is_open=(quantity>0) THEN q.bid ELSE q.ask END,price_floor),
    s.terms->>'quoteCurrency',account_currency,digits,cutoff)
  FROM vexel_live.trading_versions s JOIN vexel_live.quotes q ON q.instrument_id=s.instrument_id
  WHERE s.id=specification AND s.kind='specification' AND q.id=mark AND q.origin='test_fixture'
    AND q.source_at<=q.received_at AND q.received_at<=cutoff AND q.valid_until>cutoff
    AND (s.terms->>'method'='linear' OR s.terms->>'productMarginBasis'='quote_tick_notional_v1')
$$;

CREATE FUNCTION vexel_live.product_concentration_totals(limits jsonb,legs jsonb) RETURNS jsonb LANGUAGE sql STABLE AS $$
  WITH exposure AS (
    SELECT i.id,i.asset_class,l.lots,abs((l.conversion->>'amount')::numeric) AS notional
    FROM jsonb_to_recordset(legs) l(instrument_id uuid,lots numeric,conversion jsonb)
    JOIN vexel_live.instruments i ON i.id=l.instrument_id
  ), totals AS (
    SELECT coalesce(sum(notional),0) gross,coalesce(sum(sign(lots)*notional),0) net,
      count(*) FILTER(WHERE notional IS NULL) unavailable FROM exposure
  ), instrument AS (SELECT id,sum(notional) amount FROM exposure GROUP BY id),
  asset AS (SELECT asset_class,sum(notional) amount FROM exposure GROUP BY asset_class),
  groups AS (
    SELECT g.key,coalesce(sum(e.notional),0) amount,(g.value->>'maxGross')::numeric ceiling
    FROM jsonb_each(coalesce(limits->'groups','{}')) g
    LEFT JOIN exposure e ON (g.value->'instruments') ? e.id::text GROUP BY g.key,g.value
  )
  SELECT jsonb_build_object('status',CASE WHEN unavailable>0 THEN 'product_exposure_unavailable'
    WHEN gross>(limits->>'maxGross')::numeric THEN 'product_gross_limit'
    WHEN abs(net)>(limits->>'maxNet')::numeric THEN 'product_net_limit'
    WHEN EXISTS(SELECT 1 FROM instrument WHERE amount>(limits->'instruments'->>id::text)::numeric) THEN 'product_instrument_limit'
    WHEN EXISTS(SELECT 1 FROM asset WHERE amount>(limits->'assetClasses'->>asset_class)::numeric) THEN 'product_asset_class_limit'
    WHEN EXISTS(SELECT 1 FROM groups WHERE amount>ceiling) THEN 'product_correlated_group_limit'
    ELSE 'current' END,
    'gross',CASE WHEN unavailable=0 THEN trim_scale(gross)::text END,'net',CASE WHEN unavailable=0 THEN trim_scale(net)::text END,
    'instruments',coalesce((SELECT jsonb_object_agg(id,trim_scale(amount)::text) FROM instrument),'{}'),
    'assetClasses',coalesce((SELECT jsonb_object_agg(asset_class,trim_scale(amount)::text) FROM asset),'{}'),
    'groups',coalesce((SELECT jsonb_object_agg(key,trim_scale(amount)::text) FROM groups),'{}')) FROM totals
$$;

CREATE FUNCTION vexel_live.product_concentration_snapshot(target uuid,marks uuid[],cutoff timestamptz,excluded uuid,
  proposed_instrument uuid,proposed_spec uuid,proposed_lots numeric,trigger_price numeric,limit_price numeric)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  WITH policy AS (SELECT * FROM vexel_live.product_concentration_policy(target,cutoff)), legs AS (
    SELECT p.instrument_id,p.specification_id,p.remaining AS lots,true AS is_open,'position' AS source,p.position_id AS source_id,
      NULL::numeric AS price_floor
    FROM vexel_live.positions p WHERE p.account_id=target AND p.remaining<>0
    UNION ALL
    SELECT s.instrument_id,s.specification_id,(s.terms->>'lots')::numeric*CASE WHEN s.side='buy' THEN 1 ELSE -1 END,
      false,'pending',s.id,greatest((s.terms->>'trigger')::numeric,(s.terms->>'limit')::numeric)
    FROM vexel_live.staging_instructions s WHERE s.account_id=target AND s.kind<>'protection'
      AND s.state IN ('working','armed') AND s.id IS DISTINCT FROM excluded AND (s.expires_at IS NULL OR s.expires_at>cutoff)
    UNION ALL SELECT proposed_instrument,proposed_spec,proposed_lots,false,'proposed',NULL::uuid,greatest(trigger_price,limit_price)
    WHERE proposed_instrument IS NOT NULL
  ), priced AS (
    SELECT l.*,q.id AS quote_id,vexel_live.product_concentration_conversion(l.specification_id,q.id,l.lots,l.is_open,
      p.currency,p.digits,cutoff,l.price_floor) AS conversion
    FROM legs l CROSS JOIN policy p
    LEFT JOIN LATERAL (SELECT id FROM vexel_live.quotes WHERE instrument_id=l.instrument_id AND id=ANY(marks)
      AND received_at<=cutoff AND valid_until>cutoff ORDER BY sequence DESC LIMIT 1) q ON true
  ), evidence AS (
    SELECT coalesce(jsonb_agg(to_jsonb(priced)||jsonb_build_object('lots',lots::text,'price_floor',price_floor::text)
      ORDER BY source,source_id,instrument_id),'[]') legs
    FROM priced
  )
  SELECT vexel_live.product_concentration_totals(p.limits,e.legs)||
    jsonb_build_object('policyId',p.policy_id,'currency',p.currency,'asOf',cutoff,'evidence',e.legs)
  FROM policy p CROSS JOIN evidence e
$$;

CREATE FUNCTION vexel_live.verify_product_concentration(target uuid,snapshot jsonb) RETURNS boolean LANGUAGE sql STABLE AS $$
  WITH policy AS (SELECT * FROM vexel_live.product_concentration_policy(target,(snapshot->>'asOf')::timestamptz)),
  reconstructed AS (
    SELECT p.policy_id,p.currency,p.limits,coalesce((
      SELECT jsonb_agg(l.value||jsonb_build_object('conversion',CASE WHEN s.instrument_id::text=l.value->>'instrument_id'
        THEN vexel_live.product_concentration_conversion(s.id,(l.value->>'quote_id')::uuid,(l.value->>'lots')::numeric,
          (l.value->>'is_open')::boolean,p.currency,p.digits,(snapshot->>'asOf')::timestamptz,
          (l.value->>'price_floor')::numeric) END) ORDER BY l.ordinality)
      FROM jsonb_array_elements(snapshot->'evidence') WITH ORDINALITY l
      LEFT JOIN vexel_live.trading_versions s ON s.id::text=l.value->>'specification_id'
    ),'[]') AS legs FROM policy p
  )
  SELECT coalesce((SELECT policy_id::text=snapshot->>'policyId' AND currency=snapshot->>'currency'
    AND legs=snapshot->'evidence' AND vexel_live.product_concentration_totals(limits,legs)=
      (snapshot-'policyId'-'currency'-'asOf'-'evidence') FROM reconstructed),false)
$$;
