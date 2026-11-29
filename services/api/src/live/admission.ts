import type { PoolClient } from "pg";

type LivePreflight =
  | { status:"blocked"; reason:"account_unavailable"|"instrument_authority_unavailable" }
  | { status:"blocked"; reason:"live_release_blocked"; evidence:{
      accountDecisionId:string;
      specificationId:string;
      entitlementId:string;
      executionPolicyId:string;
      riskPolicyId:string;
    } };

/** Run inside the future writer's transaction. Account then instrument locks order the decision against staff transitions. */
export async function liveOrderPreflight(client:PoolClient,customer:string,account:string,instrument:string):Promise<LivePreflight> {
  const owner=await client.query(`SELECT id FROM vexel_live.accounts WHERE id=$1 AND customer_id=$2 FOR SHARE`,
    [account,customer]);
  if (!owner.rowCount) return {status:"blocked",reason:"account_unavailable"};
  const {rows:[approval]}=await client.query(`SELECT decision_id FROM vexel_live.current_account_eligibility
    WHERE account_id=$1 AND eligible`,[account]);
  if (!approval) return {status:"blocked",reason:"account_unavailable"};
  const listed=await client.query("SELECT id FROM vexel_live.instruments WHERE id=$1 FOR SHARE",[instrument]);
  if (!listed.rowCount) return {status:"blocked",reason:"instrument_authority_unavailable"};
  const {rows:[authority]}=await client.query(`SELECT specification_id,entitlement_id,execution_policy_id,risk_policy_id
    FROM vexel_live.effective_instrument_authority WHERE instrument_id=$1`,[instrument]);
  if (!authority) return {status:"blocked",reason:"instrument_authority_unavailable"};
  return {status:"blocked",reason:"live_release_blocked",evidence:{
    accountDecisionId:approval.decision_id,specificationId:authority.specification_id,entitlementId:authority.entitlement_id,
    executionPolicyId:authority.execution_policy_id,riskPolicyId:authority.risk_policy_id,
  }};
}
