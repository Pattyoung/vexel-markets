ALTER TABLE vexel.finance_versions DROP CONSTRAINT finance_versions_kind_check;
ALTER TABLE vexel.finance_versions ADD CONSTRAINT finance_versions_kind_check
  CHECK(kind IN ('currency','conversion','entitlement','correction','chart','commission','financing','residual',
    'accounting_assignment','payment_entitlement','rollover_runner','charge_correction','cash_refund'));
ALTER TABLE vexel.payment_evidence DROP CONSTRAINT payment_evidence_direction_check;
ALTER TABLE vexel.payment_evidence ADD CONSTRAINT payment_evidence_direction_check CHECK(direction IN ('deposit','withdrawal','refund'));

CREATE TABLE vexel.cash_refunds (
  id uuid PRIMARY KEY REFERENCES vexel.finance_activations(version_id),
  deposit_id uuid UNIQUE NOT NULL REFERENCES vexel.operations,
  evidence_id uuid UNIQUE NOT NULL REFERENCES vexel.payment_evidence,
  account_id uuid NOT NULL REFERENCES vexel.accounting_assignments,
  currency text NOT NULL,
  amount vexel.amount NOT NULL,
  effective_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(account_id,currency) REFERENCES vexel.trading_accounts(id,currency)
);
CREATE TRIGGER immutable_cash_refunds BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.cash_refunds
FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

CREATE VIEW vexel.cash_refund_exceptions AS
SELECT r.id,r.account_id,'refund_evidence_or_journal_mismatch'::text AS reason
FROM vexel.cash_refunds r JOIN vexel.operations o ON o.id=r.deposit_id
JOIN vexel.finance_versions v ON v.id=r.id JOIN vexel.finance_activations a ON a.version_id=r.id
JOIN vexel.payment_evidence p ON p.id=r.evidence_id
LEFT JOIN vexel.payment_consumptions c ON c.operation_id=r.deposit_id
LEFT JOIN vexel.payment_evidence original ON original.id=c.payment_id
WHERE o.kind<>'deposit' OR o.destination_id<>r.account_id OR o.currency<>r.currency OR o.amount<>r.amount
 OR v.kind<>'cash_refund' OR v.scope<>r.deposit_id::text OR v.terms->>'paymentId' IS DISTINCT FROM r.evidence_id::text
 OR r.effective_at<v.starts_at OR r.effective_at>=v.ends_at OR r.effective_at<a.activated_at
 OR p.direction<>'refund' OR p.account_id<>r.account_id OR p.currency<>r.currency OR p.amount<>r.amount
 OR p.provider IS DISTINCT FROM original.provider OR p.evidence->>'originalProviderTransaction' IS DISTINCT FROM original.provider_transaction
 OR (SELECT count(*) FROM vexel.entity_journals j WHERE j.event_type='cash_refund' AND j.event_id=r.id)<>2
 OR EXISTS (SELECT 1 FROM vexel.entity_journals j WHERE j.event_type='cash_refund' AND j.event_id=r.id AND
   (j.currency<>r.currency OR j.amount<>r.amount OR (j.leg='customer' AND j.debit_account IS DISTINCT FROM r.account_id)));
CREATE FUNCTION vexel.require_cash_refund() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM vexel.cash_refund_exceptions WHERE id=NEW.id)
  THEN RAISE EXCEPTION 'Refund requires approved verified evidence and journal pairs' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER verified_refund_bundle AFTER INSERT ON vexel.cash_refunds DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION vexel.require_cash_refund();


CREATE OR REPLACE VIEW vexel.entity_source_balances AS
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
  UNION ALL SELECT account_id,-amount FROM vexel.cash_refunds
), totals AS (
  SELECT m.account_id,sum(m.delta) AS expected FROM movements m
  JOIN vexel.accounting_assignments a ON a.account_id=m.account_id GROUP BY m.account_id
)
SELECT a.account_id,a.entity,t.currency,coalesce(x.expected,0) AS expected,b.balance AS actual
FROM vexel.accounting_assignments a JOIN vexel.trading_accounts t ON t.id=a.account_id
JOIN vexel.effective_account_balances b ON b.account_id=a.account_id LEFT JOIN totals x ON x.account_id=a.account_id;
