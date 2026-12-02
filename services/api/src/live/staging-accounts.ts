import { randomUUID } from "node:crypto";
import type { Pool,PoolClient } from "pg";

const uuid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const currencyCode=/^[A-Z]{3}$/;
const integer=(value:unknown):value is number=>Number.isSafeInteger(value) && Number(value)>0;

export function validAccountProduct(terms:Record<string,unknown>) {
  const {accountType,legalEntity,currencies,leverages,minimumLeverage,maximumLeverage,maximumAccounts,customerIds}=terms;
  const known=["accountType","legalEntity","currencies","leverages","minimumLeverage","maximumLeverage","maximumAccounts","customerIds",
    "marginModel","maintenanceFraction","commission","jurisdiction","jurisdictionMaxLeverage","assetClass"];
  return Object.keys(terms).every(key=>known.includes(key))
    && typeof accountType==="string" && /^[a-z][a-z0-9_-]{1,49}$/.test(accountType)
    && typeof legalEntity==="string" && /^[a-z][a-z0-9_-]{1,79}$/.test(legalEntity)
    && Array.isArray(currencies) && currencies.length>0 && currencies.every(value=>typeof value==="string" && currencyCode.test(value))
    && integer(minimumLeverage) && integer(maximumLeverage) && maximumLeverage>=minimumLeverage
    && Array.isArray(leverages) && leverages.length>0 && leverages.every(value=>integer(value) && value>=minimumLeverage && value<=maximumLeverage)
    && integer(maximumAccounts) && maximumAccounts<=100
    && Array.isArray(customerIds) && customerIds.length>0 && customerIds.every(value=>typeof value==="string" && uuid.test(value))
    && (terms.assetClass===undefined || (typeof terms.assetClass==="string" && /^[a-z][a-z_-]{1,29}$/.test(terms.assetClass)))
    && (terms.jurisdiction===undefined ? terms.jurisdictionMaxLeverage===undefined :
      typeof terms.jurisdiction==="string" && /^[A-Z]{2}$/.test(terms.jurisdiction) && integer(terms.jurisdictionMaxLeverage))
    && (terms.commission===undefined || validCommission(terms.commission,currencies))
    && (terms.marginModel===undefined ? terms.maintenanceFraction===undefined :
      terms.marginModel==="notional_v1" && typeof terms.maintenanceFraction==="string"
        && /^(0\.[0-9]{1,8}|1)$/.test(terms.maintenanceFraction) && Number(terms.maintenanceFraction)>0);
}

function validCommission(value:unknown,currencies:unknown[]) {
  if (!value || typeof value!=="object" || Array.isArray(value)) return false;
  const terms=value as Record<string,unknown>;
  return Object.keys(terms).length===3 && currencies.length===1 && terms.currency===currencies[0] &&
    ["fixed","per_lot","percent_notional"].includes(String(terms.method)) &&
    typeof terms.amount==="string" && /^[0-9]{1,16}(\.\d{1,10})?$/.test(terms.amount);
}

function permitsLeverage(terms:Record<string,unknown>,risk:Record<string,unknown>,leverage:number) {
  if (integer(terms.jurisdictionMaxLeverage) && leverage>terms.jurisdictionMaxLeverage) return false;
  return terms.marginModel==="notional_v1"
    ? integer(risk.maxProductLeverage) && leverage<=risk.maxProductLeverage && risk.pendingMargin==="reserve_fixed_v1"
    : risk.accountLeverage===leverage;
}

async function currentJurisdiction(db:Pool|PoolClient,customer:string) {
  const {rows:[row]}=await db.query(`SELECT CASE WHEN valid_until>clock_timestamp() THEN jurisdiction END AS jurisdiction
    FROM vexel_live.staging_customer_jurisdictions WHERE customer_id=$1 ORDER BY id DESC LIMIT 1`,[customer]);
  return row?.jurisdiction;
}

export async function allowsStagingProduct(client:PoolClient,account:string,instrument:string,risk:Record<string,unknown>) {
  const {rows:[config]}=await client.query(`SELECT c.leverage,v.instrument_id,v.id AS effective,v.terms,a.customer_id,i.asset_class,h.action
    FROM vexel_live.staging_account_configurations c LEFT JOIN vexel_live.effective_trading_versions v ON v.id=c.policy_id
    JOIN vexel_live.accounts a ON a.id=c.account_id LEFT JOIN vexel_live.instruments i ON i.id=v.instrument_id
    LEFT JOIN vexel_live.staging_product_heads h ON h.product_id=c.policy_id
    WHERE c.account_id=$1`,[account]);
  return !config || Boolean(config.effective && config.action!=="suspend" && config.instrument_id===instrument &&
    permitsLeverage(config.terms,risk,config.leverage) &&
    (!config.terms.assetClass || config.terms.assetClass===config.asset_class) &&
    (!config.terms.jurisdiction || config.terms.jurisdiction===await currentJurisdiction(client,config.customer_id)));
}

export class StagingAccounts {
  constructor(private readonly pool:Pool) {}

  async classify(actor:string,customer:string,correlation:string,jurisdiction:string,evidence:string,until:string) {
    if (!uuid.test(customer) || !/^[A-Z]{2}$/.test(jurisdiction) || evidence.trim().length<5 || evidence.length>255
      || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(until) || !(Date.parse(until)>Date.now()))
      return {status:"invalid_classification"};
    return this.transaction(async db=>{
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,2601))",[customer]);
      const target=await db.query("SELECT id FROM vexel_live.identities WHERE id=$1 AND role='customer'",[customer]);
      if (!target.rowCount) return {status:"not_found"};
      await db.query(`INSERT INTO vexel_live.staging_customer_jurisdictions(customer_id,jurisdiction,reviewer,evidence_reference,valid_until)
        VALUES($1,$2,$3,$4,$5)`,[customer,jurisdiction,actor,evidence.trim(),until]);
      await this.audit(db,actor,correlation,"jurisdiction_classified",{customer,jurisdiction,evidence,validUntil:until});
      return {status:"recorded"};
    });
  }

  async options(customer:string) {
    const jurisdiction=await currentJurisdiction(this.pool,customer);
    const {rows}=await this.pool.query(`SELECT p.id,p.instrument_id AS "instrumentId",p.terms,r.terms AS risk,i.asset_class
      FROM vexel_live.effective_trading_versions p JOIN vexel_live.effective_trading_versions r USING(instrument_id)
      JOIN vexel_live.instruments i ON i.id=p.instrument_id
      LEFT JOIN vexel_live.staging_product_heads h ON h.product_id=p.id
      WHERE p.kind='account_product' AND r.kind='risk' AND p.terms->'customerIds' ? $1 AND h.action IS DISTINCT FROM 'suspend'
      ORDER BY p.id LIMIT 100`,[customer]);
    return rows.flatMap(({id,instrumentId,terms,risk,asset_class})=>{
      if ((terms.jurisdiction && terms.jurisdiction!==jurisdiction) || (terms.assetClass && terms.assetClass!==asset_class)) return [];
      const leverages=terms.leverages.filter((value:number)=>permitsLeverage(terms,risk,value));
      return leverages.length ? [{id,instrumentId,accountType:terms.accountType,currencies:terms.currencies,leverages,
        marginModel:terms.marginModel ?? "instrument",maintenanceFraction:terms.maintenanceFraction,
        commission:terms.commission,jurisdiction:terms.jurisdiction,assetClass:asset_class}] : [];
    });
  }

  async review(actor:string,account:string,correlation:string,decision:string,evidence:string,validUntil:string) {
    if (!["approved","suspended","rejected"].includes(decision) || evidence.trim().length<5 || evidence.length>255
      || (decision==="approved" && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(validUntil)
        || !(Date.parse(validUntil)>Date.now())))) return {status:"invalid_review"};
    return this.transaction(async db=>{
      const {rows:[config]}=await db.query(`SELECT c.*,v.instrument_id,a.customer_id FROM vexel_live.accounts a
        JOIN vexel_live.staging_account_configurations c ON c.account_id=a.id
        JOIN vexel_live.trading_versions v ON v.id=c.policy_id WHERE a.id=$1 AND a.customer_id<>$2
        AND NOT EXISTS(SELECT 1 FROM vexel_live.staging_account_closures x WHERE x.account_id=a.id) FOR UPDATE OF a`,[account,actor]);
      if (!config) return {status:"not_found"};
      await db.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,2601))",[config.customer_id]);
      await db.query("SELECT id FROM vexel_live.instruments WHERE id=$1 FOR SHARE",[config.instrument_id]);
      const end=decision==="approved" ? validUntil : null;
      if (end) {
        const {rows:[risk]}=await db.query(`SELECT terms FROM vexel_live.effective_trading_versions
          WHERE instrument_id=$1 AND kind='risk' AND effective_window @> $2::timestamptz`,[config.instrument_id,end]);
        const product=await db.query(`SELECT 1 FROM vexel_live.effective_trading_versions
          WHERE id=$1 AND effective_window @> $2::timestamptz`,[config.policy_id,end]);
        if (!risk || !product.rowCount || !await allowsStagingProduct(db,account,config.instrument_id,risk.terms))
          return {status:"configuration_unavailable"};
      }
      await db.query(`INSERT INTO vexel_live.account_eligibility(id,account_id,reviewer_id,decision,evidence_reference,valid_until)
        VALUES($1,$2,$3,$4,$5,$6)`,[randomUUID(),account,actor,decision,evidence.trim(),end]);
      await this.audit(db,actor,correlation,"reviewed",{accountId:account,decision,policyId:config.policy_id});
      return {status:"recorded"};
    });
  }

  async create(customer:string,correlation:string,input:{policy:string;currency:string;leverage:string;key:string}) {
    if (!uuid.test(input.policy) || !uuid.test(input.key) || !currencyCode.test(input.currency)
      || !/^[1-9]\d{0,8}$/.test(input.leverage)) return {status:"invalid_configuration"};
    return this.transaction(async db=>{
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,2601))",[customer]);
      const {rows:[prior]}=await db.query(`SELECT a.id,a.currency,c.policy_id,c.leverage
        FROM vexel_live.staging_account_configurations c JOIN vexel_live.accounts a ON a.id=c.account_id
        WHERE a.customer_id=$1 AND c.request_key=$2`,[customer,input.key]);
      const leverage=Number(input.leverage);
      if (prior) return prior.policy_id===input.policy && prior.currency===input.currency && prior.leverage===leverage
        ? {status:"created",accountId:prior.id} : {status:"request_key_conflict"};
      const {rows:[policy]}=await db.query(`SELECT v.terms,v.instrument_id,i.asset_class FROM vexel_live.effective_trading_versions v
        JOIN vexel_live.instruments i ON i.id=v.instrument_id WHERE v.id=$1 AND v.kind='account_product'`,[input.policy]);
      if (!policy) return {status:"configuration_unavailable"};
      await db.query("SELECT id FROM vexel_live.instruments WHERE id=$1 FOR SHARE",[policy.instrument_id]);
      const {rows:[effective]}=await db.query(`SELECT terms FROM vexel_live.effective_trading_versions
        WHERE id=$1 AND kind='account_product' AND terms->'customerIds' ? $2
        AND NOT EXISTS(SELECT 1 FROM vexel_live.staging_product_heads h WHERE h.product_id=$1 AND h.action='suspend')`,[input.policy,customer]);
      const terms=effective?.terms;
      if (!terms || !terms.currencies.includes(input.currency) || !terms.leverages.includes(leverage))
        return {status:"configuration_unavailable"};
      if ((terms.assetClass && terms.assetClass!==policy.asset_class) ||
        (terms.jurisdiction && terms.jurisdiction!==await currentJurisdiction(db,customer))) return {status:"jurisdiction_or_asset_restricted"};
      const {rows:[caps]}=await db.query(`SELECT terms FROM vexel_live.effective_trading_versions WHERE instrument_id=$1 AND kind='risk'`,
        [policy.instrument_id]);
      if (!caps || !permitsLeverage(terms,caps.terms,leverage))
        return {status:"leverage_restricted"};
      const {rows:[count]}=await db.query(`SELECT count(*)::integer AS open FROM vexel_live.accounts a
        LEFT JOIN vexel_live.staging_account_closures x ON x.account_id=a.id WHERE a.customer_id=$1 AND x.account_id IS NULL`,[customer]);
      if (count.open>=terms.maximumAccounts) return {status:"account_limit_reached"};
      const {rows:charts}=await db.query(`SELECT id FROM vexel_live.charts WHERE entity=$1 AND currency=$2
        AND active_window @> clock_timestamp() LIMIT 2`,[terms.legalEntity,input.currency]);
      if (charts.length!==1) return {status:"accounting_unavailable"};
      const accountId=randomUUID();
      await db.query("INSERT INTO vexel_live.accounts(id,customer_id,legal_entity,currency) VALUES($1,$2,$3,$4)",
        [accountId,customer,terms.legalEntity,input.currency]);
      await db.query("INSERT INTO vexel_live.account_books(account_id,chart_id,entity,currency) VALUES($1,$2,$3,$4)",
        [accountId,charts[0].id,terms.legalEntity,input.currency]);
      await db.query(`INSERT INTO vexel_live.staging_account_configurations(account_id,policy_id,account_type,leverage,request_key)
        VALUES($1,$2,$3,$4,$5)`,[accountId,input.policy,terms.accountType,leverage,input.key]);
      await this.audit(db,customer,correlation,"created",{accountId,policyId:input.policy,leverage});
      return {status:"created",accountId};
    });
  }

  async close(customer:string,account:string,correlation:string) {
    return this.transaction(async db=>{
      const owner=await db.query("SELECT id FROM vexel_live.accounts WHERE id=$1 AND customer_id=$2 FOR UPDATE",[account,customer]);
      if (!owner.rowCount) return {status:"not_found"};
      if ((await db.query("SELECT 1 FROM vexel_live.staging_account_closures WHERE account_id=$1",[account])).rowCount)
        return {status:"closed"};
      const {rows:[eligible]}=await db.query(`SELECT b.balance=0 AND NOT EXISTS(
        SELECT 1 FROM vexel_live.positions p WHERE p.account_id=b.account_id AND p.remaining<>0)
        AND NOT EXISTS(SELECT 1 FROM vexel_live.staging_instructions i WHERE i.account_id=b.account_id AND i.state IN ('working','armed'))
        AND NOT EXISTS(SELECT 1 FROM vexel_live.financing_accruals a WHERE a.account_id=b.account_id
          AND NOT EXISTS(SELECT 1 FROM vexel_live.financing_postings f WHERE f.accrual_id=a.id)) AS allowed
        FROM vexel_live.balances b JOIN vexel_live.staging_account_configurations c USING(account_id)
        WHERE b.account_id=$1`,[account]);
      if (!eligible?.allowed) return {status:"closure_blocked"};
      await db.query("INSERT INTO vexel_live.staging_account_closures(account_id) VALUES($1)",[account]);
      await this.audit(db,customer,correlation,"closed",{accountId:account});
      return {status:"closed"};
    });
  }

  private async audit(db:PoolClient,actor:string,correlation:string,action:string,evidence:object) {
    await db.query(`INSERT INTO vexel_live.audit_outbox(event_id,kind,actor,correlation,evidence) VALUES($1,$2,$3,$4,$5)`,
      [randomUUID(),"staging.account."+action+".v1",actor,correlation,evidence]);
  }

  private async transaction<T>(work:(db:PoolClient)=>Promise<T>) {
    const db=await this.pool.connect();
    let discard=false;
    try {
      await db.query("BEGIN");
      const result=await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      try {await db.query("ROLLBACK");} catch {discard=true;}
      throw error;
    } finally {db.release(discard);}
  }
}
