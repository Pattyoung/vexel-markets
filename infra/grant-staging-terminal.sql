\set ON_ERROR_STOP on
-- Use a dedicated role created by the platform administrator. Run only on the isolated staging database.
DO $$
BEGIN
  IF NOT vexel_live.fixture_evidence_allowed() OR to_regnamespace('vexel') IS NOT NULL
  THEN RAISE EXCEPTION 'Staging grants require the isolated fixture database'; END IF;
END;
$$;
GRANT USAGE ON SCHEMA vexel_live TO vexel_staging_runtime;
GRANT SELECT ON ALL TABLES IN SCHEMA vexel_live TO vexel_staging_runtime;
GRANT INSERT ON vexel_live.accounts,vexel_live.account_books,vexel_live.account_eligibility,vexel_live.staging_account_configurations,
  vexel_live.staging_account_closures,vexel_live.staging_customer_jurisdictions,vexel_live.staging_product_controls TO vexel_staging_runtime;
GRANT INSERT ON vexel_live.staging_leverage_requests,vexel_live.staging_leverage_decisions TO vexel_staging_runtime;
GRANT INSERT ON vexel_live.identities,vexel_live.credentials,vexel_live.sessions,vexel_live.refresh_history,
  vexel_live.identity_challenges,vexel_live.identity_throttle,vexel_live.security_events,vexel_live.orders,
  vexel_live.fills,vexel_live.allocations,vexel_live.journals,vexel_live.audit_outbox,vexel_live.terminal_events,
  vexel_live.requote_offers,vexel_live.requote_resolutions TO vexel_staging_runtime;
GRANT UPDATE ON vexel_live.credentials,vexel_live.sessions,vexel_live.identity_challenges,vexel_live.identity_throttle,
  vexel_live.accounts,vexel_live.instruments,vexel_live.requote_offers TO vexel_staging_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA vexel_live TO vexel_staging_runtime;
GRANT INSERT ON vexel_live.staging_instructions,vexel_live.staging_instruction_history,
  vexel_live.staging_instruction_requests TO vexel_staging_runtime;
GRANT UPDATE ON vexel_live.staging_instructions TO vexel_staging_runtime;
GRANT INSERT ON vexel_live.staging_risk_events TO vexel_staging_runtime;
GRANT INSERT ON vexel_live.financing_batches,vexel_live.financing_accruals,vexel_live.financing_postings,
  vexel_live.financing_failures,vexel_live.functional_financing_journals TO vexel_staging_runtime;
GRANT INSERT ON vexel_live.fx_exposures,vexel_live.fx_settlement_requests,vexel_live.fx_settlements TO vexel_staging_runtime;
GRANT INSERT ON vexel_live.fx_settlement_dispositions TO vexel_staging_runtime;
GRANT INSERT ON vexel_live.trading_versions,vexel_live.trading_version_reviews,vexel_live.trading_version_activations,
  vexel_live.trading_version_retirements,vexel_live.staging_policy_finance_reviews,vexel_live.staging_policy_declines
  TO vexel_staging_runtime;
