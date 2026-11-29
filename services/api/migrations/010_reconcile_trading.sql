CREATE VIEW vexel.execution_reconstruction_exceptions AS
WITH history AS (
  SELECT f.*,
    sum(CASE WHEN o.side='buy' THEN o.lots ELSE -o.lots END) OVER
      (PARTITION BY f.position_id ORDER BY f.position_version ROWS UNBOUNDED PRECEDING) AS expected_lots,
    row_number() OVER (PARTITION BY f.position_id ORDER BY f.position_version) AS expected_version,
    CASE WHEN o.side='buy' THEN q.ask ELSE q.bid END AS expected_price,
    first_value(f.price) OVER (PARTITION BY f.position_id ORDER BY f.position_version) AS entry_price,
    first_value(CASE WHEN o.side='buy' THEN 1 ELSE -1 END) OVER
      (PARTITION BY f.position_id ORDER BY f.position_version) AS opening_sign,
    o.lots,o.account_id,o.instrument_id,s.terms
  FROM vexel.execution_fills f JOIN vexel.order_decisions o ON o.id=f.order_id
  JOIN vexel.broker_quotes q ON q.id=f.quote_id
  LEFT JOIN vexel.trading_versions s ON s.id=f.contract_version
)
SELECT h.id AS execution_id,h.position_id,v.reason
FROM history h LEFT JOIN vexel.fx_settlements x ON x.execution_id=h.id
LEFT JOIN vexel.dealing_allocations d ON d.execution_id=h.id AND d.allocation_no=1
CROSS JOIN LATERAL (VALUES
  ('execution_price',h.price IS DISTINCT FROM h.expected_price),
  ('position_quantity',h.remaining_lots IS DISTINCT FROM h.expected_lots OR h.position_version<>h.expected_version),
  ('dealing_allocation',d.position_lots IS DISTINCT FROM h.expected_lots OR d.account_id IS DISTINCT FROM h.account_id
    OR d.instrument_id IS DISTINCT FROM h.instrument_id),
  ('original_currency_pnl',h.fx_settlement_required AND h.terms->>'method'='linear' AND
    x.raw_profit IS DISTINCT FROM CASE WHEN h.position_version=1 THEN 0
      ELSE (h.price-h.entry_price)*h.opening_sign*h.lots*(h.terms->>'contractSize')::numeric END)
) v(reason,mismatch)
WHERE v.mismatch;

CREATE VIEW vexel.charge_fx_evidence_exceptions AS
SELECT c.id,v.leg,'rate_evidence_mismatch'::text AS reason
FROM vexel.trade_charges c
CROSS JOIN LATERAL (VALUES ('account'),('original'),('functional')) v(leg)
CROSS JOIN LATERAL jsonb_array_elements(c.evidence->v.leg->'factors') f
LEFT JOIN vexel.fx_observations o ON o.id::text=f->>'observationId'
WHERE o.id IS NULL OR o.provider IS DISTINCT FROM f->>'provider'
  OR o.entitlement_id::text IS DISTINCT FROM f->>'entitlementId' OR o.quality<>'verified'
  OR (CASE f->>'side' WHEN 'bid' THEN o.bid WHEN 'ask' THEN o.ask END) IS DISTINCT FROM (f->>'rate')::numeric;
