import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { atoms } from "../market/pricing";
import { validAccountProduct } from "./staging-accounts";

export const staffPolicyRoles:Record<string,string>={propose:"policy_author",review:"policy_reviewer",
  reject:"policy_reviewer",return:"policy_reviewer",finance:"finance",activate:"policy_activator",retire:"policy_activator",
  suspend:"policy_activator",resume:"policy_activator"};
export const policyReaders=new Set([...Object.values(staffPolicyRoles),"operations","dealing"]);
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const iso=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/;
const text=(value:unknown)=>typeof value==="string" ? value : "";
const object=(value:unknown):value is Record<string,unknown>=>!!value && typeof value==="object" && !Array.isArray(value);

export class StagingPolicy {
  constructor(private readonly pool:Pool) {}

  async list() {
    return (await this.pool.query(`SELECT p.id,i.symbol,p.instrument_id,p.account_id,p.kind,p.terms,p.effective_window::text,
      p.proposed_by,r.reviewer,f.reviewer AS finance_reviewer,a.activated_by,
      CASE WHEN d.version_id IS NOT NULL THEN d.decision WHEN t.version_id IS NOT NULL THEN 'retired'
        WHEN a.version_id IS NOT NULL AND p.effective_window @> statement_timestamp() AND h.action='suspend' THEN 'suspended'
        WHEN a.version_id IS NOT NULL AND p.effective_window @> statement_timestamp() THEN 'effective'
        WHEN a.version_id IS NOT NULL AND upper(p.effective_window)<=statement_timestamp() THEN 'expired'
        WHEN a.version_id IS NOT NULL THEN 'scheduled'
        WHEN f.version_id IS NOT NULL THEN 'finance_approved' WHEN r.version_id IS NOT NULL THEN 'reviewed'
        ELSE 'proposed' END AS status
      FROM vexel_live.trading_versions p JOIN vexel_live.instruments i ON i.id=p.instrument_id
      LEFT JOIN vexel_live.trading_version_reviews r ON r.version_id=p.id
      LEFT JOIN vexel_live.staging_policy_finance_reviews f ON f.version_id=p.id
      LEFT JOIN vexel_live.trading_version_activations a ON a.version_id=p.id
      LEFT JOIN vexel_live.trading_version_retirements t ON t.version_id=p.id
      LEFT JOIN vexel_live.staging_policy_declines d ON d.version_id=p.id
      LEFT JOIN vexel_live.staging_product_heads h ON h.product_id=p.id
      WHERE p.terms->>'staffWorkflow'='staging_v1' ORDER BY p.created_at DESC,p.id LIMIT 100`)).rows;
  }

  async execute(action:string,actor:string,correlation:string,body:Record<string,unknown>) {
    const reason=text(body.reason).trim();
    const version=action==="propose" ? randomUUID() : text(body.versionId);
    if (!reason || reason.length>255 || !uuid.test(version)) return {status:"invalid_request",reason:"version_and_reason_required"};
    const client=await this.pool.connect();
    let discard=false;
    try {
      await client.query("BEGIN");
      if (action==="propose") {
        const {kind,instrumentId,accountId,terms,effectiveFrom,effectiveTo}=body;
        if (!["risk","specification","account_risk","history_rights","account_product"].includes(text(kind)) || !uuid.test(text(instrumentId)) || !object(terms)
          || (kind==="account_risk" && !uuid.test(text(accountId)))
          || !iso.test(text(effectiveFrom)) || !iso.test(text(effectiveTo))
          || !(Date.parse(text(effectiveTo))>Date.parse(text(effectiveFrom)))) {
          await client.query("ROLLBACK");return {status:"invalid_request",reason:"invalid_proposal"};
        }
        const {rows:[validation]}=kind==="account_product" ? {rows:[{valid:validAccountProduct(terms)}]} : kind==="specification"
          ? await client.query("SELECT vexel_live.contract_multiplier($1) IS NOT NULL AS valid",[terms])
          : kind==="account_risk" ? await client.query("SELECT vexel_live.portfolio_band_requirement($1,1,2) IS NOT NULL AS valid",[terms])
          : kind==="history_rights" ? {rows:[{valid:uuid.test(text(terms.permissionId)) && text(terms.evidenceReference).trim().length>0
            && text(terms.evidenceReference).length<=500 && typeof terms.storageAllowed==="boolean"
            && typeof terms.customerDisplay==="boolean" && (!terms.customerDisplay || terms.storageAllowed)}]}
          : await client.query(`SELECT vexel_live.margin_requirement($1,$2,1,$3,2,statement_timestamp()) IS NOT NULL AS valid`,
            [version,terms,object(terms.margin) ? text(terms.margin.currency) : "USD"]);
        const pricing=object(terms.pricing) ? terms.pricing : {};
        const specificationValid=kind==="history_rights" || kind==="account_product" ? true :
          kind==="account_risk" ? [terms.maxGross,terms.maxNet,terms.maxInstrumentShare,terms.maxAssetClassShare].every(atoms)
          && [terms.maxInstrumentShare,terms.maxAssetClassShare].every(value=>atoms(value)!<=atoms("1")!)
          : kind==="risk" ? [terms.maxAccountLots,terms.maxGrossLots].every(atoms)
          : Boolean([terms.contractSize,terms.minLots,terms.maxLots,terms.lotStep,pricing.tick].every(atoms)
            && (atoms(terms.minLots) ?? 0n)<=(atoms(terms.maxLots) ?? 0n)
            && [terms.profitCurrency,terms.marginCurrency].every(currency=>/^[A-Z]{3}$/.test(text(currency)))
            && text(terms.provider) && text(terms.feed) && iso.test(text(terms.sessionFrom)) && iso.test(text(terms.sessionTo))
            && Date.parse(text(terms.sessionTo))>Date.parse(text(terms.sessionFrom))
            && Array.isArray(terms.orderTypes) && terms.orderTypes.length&& terms.orderTypes.every(value=>
              ["market","limit","stop","stop_limit","protection"].includes(text(value)))
            && [pricing.spreadTicks,pricing.maxSpreadTicks,pricing.maxAgeMs,pricing.futureSkewMs,pricing.maxMoveBps,pricing.recoveryTicks]
              .every(value=>typeof value==="number" && Number.isSafeInteger(value) && value>=0)
            && Number(pricing.spreadTicks)>0 && Number(pricing.maxSpreadTicks)>=Number(pricing.spreadTicks)
            && Number(pricing.maxAgeMs)>Number(pricing.futureSkewMs) && Number(pricing.maxMoveBps)>0 && Number(pricing.recoveryTicks)>=2);
        if (!validation.valid || !specificationValid) {
          await client.query("ROLLBACK");return {status:"invalid_request",reason:"technical_validation_failed"};
        }
        await client.query(`INSERT INTO vexel_live.trading_versions(id,instrument_id,kind,terms,effective_window,proposed_by,account_id)
          VALUES($1,$2,$3,$4,tstzrange($5,$6,'[)'),$7,$8)`,[version,instrumentId,kind,
          {...terms,environment:"live",staffWorkflow:"staging_v1"},effectiveFrom,effectiveTo,actor,kind==="account_risk" ? accountId : null]);
      } else {
        const available=await client.query(`SELECT 1 FROM vexel_live.trading_versions WHERE id=$1 AND terms->>'staffWorkflow'='staging_v1'`,[version]);
        if (!available.rowCount) {await client.query("ROLLBACK");return {status:"conflict",reason:"proposal_unavailable"};}
        switch(action) {
          case "suspend": case "resume": {
            const locked=await client.query(`SELECT i.id FROM vexel_live.trading_versions p JOIN vexel_live.instruments i
              ON i.id=p.instrument_id OR (p.terms->'instruments') @> jsonb_build_array(jsonb_build_object('id',i.id))
              WHERE p.id=$1 AND p.kind='account_product' ORDER BY i.id FOR UPDATE OF i`,[version]);
            const state=await client.query(`SELECT coalesce(h.action,'resume') AS action FROM vexel_live.effective_trading_versions p
              LEFT JOIN vexel_live.staging_product_heads h ON h.product_id=p.id WHERE p.id=$1`,[version]);
            if (!locked.rowCount || !state.rowCount || state.rows[0].action===action) {
              await client.query("ROLLBACK");return {status:"conflict",reason:"product_transition_unavailable"};
            }
            await client.query(`INSERT INTO vexel_live.staging_product_controls(product_id,action,actor,reason)
              VALUES($1,$2,$3,$4)`,[version,action,actor,reason]);break;
          }
          case "review": await client.query(`INSERT INTO vexel_live.trading_version_reviews(version_id,reviewer,evidence_reference)
            VALUES($1,$2,$3)`,[version,actor,reason]);break;
          case "reject": case "return":
            await client.query(`INSERT INTO vexel_live.staging_policy_declines(version_id,reviewer,decision,reason)
              VALUES($1,$2,$3,$4)`,[version,actor,action==="reject" ? "rejected" : "returned",reason]);break;
          case "finance": await client.query(`INSERT INTO vexel_live.staging_policy_finance_reviews(version_id,reviewer,reason)
            VALUES($1,$2,$3)`,[version,actor,reason]);break;
          case "activate": await client.query(`INSERT INTO vexel_live.trading_version_activations(version_id,activated_by)
            VALUES($1,$2)`,[version,actor]);break;
          case "retire": await client.query(`INSERT INTO vexel_live.trading_version_retirements(version_id,retired_by,reason)
            VALUES($1,$2,$3)`,[version,actor,reason]);break;
        }
      }
      await client.query(`INSERT INTO vexel_live.audit_outbox(event_id,kind,actor,correlation,evidence)
        VALUES($1,$2,$3,$4,$5)`,[randomUUID(),"staging.policy."+action+".v1",actor,correlation,{version,reason}]);
      await client.query("COMMIT");
      return {status:"recorded",versionId:version};
    } catch(error) {
      try {await client.query("ROLLBACK");} catch {discard=true;}
      if (["P0001","23503","23505","23514","22007","22000"].includes((error as {code?:string}).code ?? ""))
        return {status:"conflict",reason:"policy_transition_blocked"};
      throw error;
    } finally {client.release(discard);}
  }
}
