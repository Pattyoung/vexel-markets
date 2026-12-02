-- A product can add a restriction on opening exposure. Liquidation remains a
-- separate decision under the account's approved margin and stop-out policies.
CREATE FUNCTION vexel_live.staging_maintenance_balance(target uuid, requested_instrument uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  WITH configured AS (
    SELECT p.id,p.terms->'maintenanceBalance' AS rules,a.currency,b.balance,i.asset_class
    FROM vexel_live.staging_account_configurations c
    JOIN vexel_live.accounts a ON a.id=c.account_id
    JOIN vexel_live.balances b ON b.account_id=a.id
    JOIN vexel_live.trading_versions p ON p.id=c.policy_id
    LEFT JOIN vexel_live.instruments i ON i.id=requested_instrument
    WHERE a.id=target AND p.terms ? 'maintenanceBalance' AND vexel_live.fixture_evidence_allowed()
  ), thresholds AS (
    SELECT *, (rules->'account'->>currency)::numeric AS account_floor,
      (rules->'assetClasses'->asset_class->>currency)::numeric AS asset_floor,
      (rules->'instruments'->requested_instrument::text->>currency)::numeric AS instrument_floor
    FROM configured
  ), assessed AS (
    SELECT *,greatest(account_floor,asset_floor,instrument_floor) AS floor FROM thresholds
  )
  SELECT jsonb_build_object('policyId',id,'currency',currency,'booked',trim_scale(balance)::text,
    'required',trim_scale(floor)::text,'accountFloor',trim_scale(account_floor)::text,
    'assetClassFloor',trim_scale(asset_floor)::text,'instrumentFloor',trim_scale(instrument_floor)::text,
    'instrumentId',requested_instrument,'met',balance>=floor,'effect',rules->>'effect',
    'restricted',balance<floor AND rules->>'effect'='restrict_opening')
  FROM assessed WHERE floor IS NOT NULL
$$;
