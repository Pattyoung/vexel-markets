CREATE FUNCTION vexel_live.staging_initial_deposit(account uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('currency',a.currency,'policyId',c.policy_id,
    'required',p.terms->'minimumInitialDeposit'->>a.currency,'booked',trim_scale(funding.total)::text,
    'met',funding.total>=(p.terms->'minimumInitialDeposit'->>a.currency)::numeric)
  FROM vexel_live.staging_account_configurations c
  JOIN vexel_live.accounts a ON a.id=c.account_id
  JOIN vexel_live.trading_versions p ON p.id=c.policy_id
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(j.amount),0) AS total FROM vexel_live.journals j
    JOIN vexel_live.test_opening_evidence e ON e.id=j.event_id AND e.account_id=j.account_id AND e.amount=j.amount
    WHERE j.account_id=a.id AND j.currency=a.currency AND j.kind='test_seed' AND j.book='customer'
      AND j.debit='cash_control' AND j.credit='customer_liability'
  ) funding
  WHERE a.id=account AND p.terms ? 'minimumInitialDeposit' AND vexel_live.fixture_evidence_allowed()
$$;
