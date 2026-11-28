CREATE TABLE vexel.dealing_allocations (
  execution_id uuid NOT NULL,
  allocation_no integer NOT NULL CHECK (allocation_no > 0),
  position_id uuid NOT NULL,
  position_version integer NOT NULL CHECK (position_version > 0),
  account_id uuid NOT NULL REFERENCES vexel.trading_accounts,
  instrument_id uuid NOT NULL REFERENCES vexel.instruments,
  quote_id uuid NOT NULL REFERENCES vexel.broker_quotes,
  contract_version uuid NOT NULL,
  delta_lots numeric NOT NULL CHECK (
    delta_lots <> 0 AND abs(delta_lots) < 1000000000000 AND scale(delta_lots) <= 10
  ),
  position_lots numeric NOT NULL CHECK (
    abs(position_lots) < 1000000000000 AND scale(position_lots) <= 10
  ),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  fingerprint text NOT NULL,
  PRIMARY KEY (execution_id,allocation_no),
  UNIQUE (position_id,position_version)
);
CREATE TRIGGER immutable_dealing_allocations BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel.dealing_allocations
  FOR EACH STATEMENT EXECUTE FUNCTION vexel.reject_history_change();

CREATE VIEW vexel.dealing_positions AS
SELECT DISTINCT ON (position_id)
  position_id,position_version,account_id,instrument_id,contract_version,position_lots
FROM vexel.dealing_allocations ORDER BY position_id,position_version DESC;

CREATE VIEW vexel.dealing_exposure AS
SELECT p.instrument_id,p.contract_version,CASE WHEN grouping(a.customer_id)=0 THEN a.customer_id END AS customer_id,
       sum(greatest(p.position_lots,0)) AS customer_long_lots,
       sum(greatest(-p.position_lots,0)) AS customer_short_lots,
       sum(p.position_lots) AS customer_net_lots,
       -sum(p.position_lots) AS broker_net_lots,
       sum(abs(p.position_lots)) AS gross_lots
FROM vexel.dealing_positions p JOIN vexel.trading_accounts a ON a.id=p.account_id
WHERE p.position_lots<>0
GROUP BY GROUPING SETS ((p.instrument_id,p.contract_version),(p.instrument_id,p.contract_version,a.customer_id));

CREATE INDEX dealing_history ON vexel.dealing_allocations (instrument_id,recorded_at DESC,execution_id,allocation_no);
