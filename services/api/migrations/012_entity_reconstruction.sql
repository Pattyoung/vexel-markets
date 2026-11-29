CREATE VIEW vexel.entity_source_balances AS
WITH movements AS (
  SELECT source_id AS account_id,-amount AS delta FROM vexel.operations WHERE source_id IS NOT NULL
  UNION ALL SELECT destination_id,amount FROM vexel.operations WHERE destination_id IS NOT NULL
  UNION ALL SELECT o.account_id,s.account_profit FROM vexel.fx_settlements s
    JOIN vexel.execution_fills f ON f.id=s.execution_id JOIN vexel.order_decisions o ON o.id=f.order_id
  UNION ALL SELECT o.account_id,c.account_profit-s.account_profit FROM vexel.fx_corrections c
    JOIN vexel.fx_settlements s ON s.execution_id=c.execution_id
    JOIN vexel.execution_fills f ON f.id=s.execution_id JOIN vexel.order_decisions o ON o.id=f.order_id
  UNION ALL SELECT c.account_id,c.account_delta FROM vexel.trade_charges c
  UNION ALL SELECT c.account_id,r.replacement_delta-c.account_delta FROM vexel.charge_corrections r
    JOIN vexel.trade_charges c ON c.id=r.charge_id
), totals AS (
  SELECT m.account_id,sum(m.delta) AS expected FROM movements m
  JOIN vexel.accounting_assignments a ON a.account_id=m.account_id GROUP BY m.account_id
)
SELECT a.account_id,a.entity,t.currency,coalesce(x.expected,0) AS expected,b.balance AS actual
FROM vexel.accounting_assignments a JOIN vexel.trading_accounts t ON t.id=a.account_id
JOIN vexel.effective_account_balances b ON b.account_id=a.account_id LEFT JOIN totals x ON x.account_id=a.account_id;

CREATE OR REPLACE VIEW vexel.entity_reconciliation_exceptions AS
SELECT account_id AS source_id,entity,currency,'account_event_reconstruction_mismatch'::text AS reason,
  expected::text,actual::text
FROM vexel.entity_source_balances WHERE expected<>actual
UNION ALL
SELECT e.operation_id,a.entity,o.currency,e.reason,o.amount::text,NULL
FROM vexel.entity_cash_exceptions e JOIN vexel.operations o ON o.id=e.operation_id
JOIN vexel.accounting_assignments a ON a.account_id=coalesce(o.source_id,o.destination_id)
WHERE e.reason IS NOT NULL
UNION ALL
SELECT j.event_id,j.entity,j.currency,'spread_source_mismatch',
  ((CASE WHEN o.side='buy' THEN q.ask-(r.normalized->>'ask')::numeric
    ELSE (r.normalized->>'bid')::numeric-q.bid END)*o.lots*(s.terms->>'contractSize')::numeric)::text,
  j.source->>'input'
FROM vexel.entity_journals j JOIN vexel.execution_fills f ON f.id=j.event_id
JOIN vexel.order_decisions o ON o.id=f.order_id JOIN vexel.broker_quotes q ON q.id=f.quote_id
JOIN vexel.reference_ticks r ON r.id=q.reference_id JOIN vexel.trading_versions s ON s.id=f.contract_version
WHERE j.event_type='spread' AND j.leg='original' AND (j.source->>'input')::numeric IS DISTINCT FROM
  (CASE WHEN o.side='buy' THEN q.ask-(r.normalized->>'ask')::numeric
    ELSE (r.normalized->>'bid')::numeric-q.bid END)*o.lots*(s.terms->>'contractSize')::numeric;
