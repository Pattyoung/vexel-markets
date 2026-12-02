\set ON_ERROR_STOP on
-- Run as vexel_live_migrator after live migration 007 on the dedicated database.
GRANT USAGE ON SCHEMA vexel_live TO vexel_live_runtime,vexel_live_feed;
GRANT SELECT ON vexel_live.environment TO vexel_live_runtime,vexel_live_feed;
GRANT SELECT ON vexel_live.catalogue_instruments TO vexel_live_runtime;
GRANT SELECT ON vexel_live.reference_history_grants,vexel_live.reference_history_withdrawals,
  vexel_live.reference_history_samples TO vexel_live_runtime;
GRANT SELECT,INSERT ON vexel_live.identities TO vexel_live_runtime;
GRANT SELECT,INSERT,UPDATE ON vexel_live.credentials,vexel_live.sessions,vexel_live.identity_challenges,vexel_live.identity_throttle TO vexel_live_runtime;
GRANT SELECT,INSERT ON vexel_live.refresh_history TO vexel_live_runtime;
GRANT INSERT ON vexel_live.security_events TO vexel_live_runtime;
GRANT USAGE ON SEQUENCE vexel_live.security_events_id_seq TO vexel_live_runtime;
GRANT EXECUTE ON FUNCTION vexel_live.retire_reference(uuid,uuid,text,uuid) TO vexel_live_runtime;
GRANT EXECUTE ON FUNCTION vexel_live.control_reference(uuid,uuid,text,text,uuid) TO vexel_live_runtime;
GRANT SELECT ON vexel_live.accounts,vexel_live.current_account_eligibility,vexel_live.balances,vexel_live.positions,
  vexel_live.fills,vexel_live.orders,vexel_live.journals,vexel_live.requote_offers,vexel_live.requote_resolutions,
  vexel_live.instruments,vexel_live.effective_trading_versions,vexel_live.active_reference_permissions,
  vexel_live.reference_permissions,vexel_live.reference_heads,vexel_live.provider_observations,vexel_live.provider_events,
  vexel_live.reference_control_heads TO vexel_live_runtime;
GRANT SELECT ON vexel_live.active_reference_permissions,vexel_live.effective_trading_versions TO vexel_live_feed;
GRANT SELECT,UPDATE ON vexel_live.reference_permissions TO vexel_live_feed;
GRANT SELECT,INSERT,UPDATE ON vexel_live.reference_heads TO vexel_live_feed;
GRANT SELECT,INSERT ON vexel_live.provider_observations TO vexel_live_feed;
GRANT INSERT ON vexel_live.provider_events TO vexel_live_feed;
GRANT USAGE ON SEQUENCE vexel_live.provider_observations_id_seq,vexel_live.provider_events_id_seq TO vexel_live_feed;
GRANT SELECT ON vexel_live.staging_account_configurations TO vexel_live_runtime;
