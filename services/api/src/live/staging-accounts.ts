import { randomUUID } from "node:crypto";
import type { Pool,PoolClient } from "pg";
import { reconcileLiveAccount } from "./reconcile";
import { executableStagingQuotes } from "./staging-quotes";

const uuid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const currencyCode=/^[A-Z]{3}$/;
const integer=(value:unknown):value is number=>Number.isSafeInteger(value) && Number(value)>0;

export function validAccountProduct(terms:Record<string,unknown>) {
  const {accountType,legalEntity,currencies,leverages,minimumLeverage,maximumLeverage,maximumAccounts,customerIds}=terms;
  const known=["accountType","legalEntity","currencies","leverages","minimumLeverage","maximumLeverage","maximumAccounts","customerIds",
    "marginModel","maintenanceFraction","commission","jurisdiction","jurisdictionMaxLeverage","assetClass","instruments","assetClassLeverage",
    "leverageChanges","minimumBalance","minimumInitialDeposit","deferredCommission","maintenanceBalance","concentration"];
  return Object.keys(terms).every(key=>known.includes(key))
    && validProductScope(terms)
    && validConcentration(terms.concentration)
    && (terms.deferredCommission===undefined || (terms.deferredCommission==="receivable_v1" && validCommission(terms.commission)))
    && (terms.leverageChanges===undefined || (terms.leverageChanges==="new_exposure_v1" && terms.marginModel==="notional_v1"))
    && typeof accountType==="string" && /^[a-z][a-z0-9_-]{1,49}$/.test(accountType)
    && typeof legalEntity==="string" && /^[a-z][a-z0-9_-]{1,79}$/.test(legalEntity)
    && Array.isArray(currencies) && currencies.length>0 && currencies.every(value=>typeof value==="string" && currencyCode.test(value))
    && validMaintenanceBalance(terms.maintenanceBalance,currencies)
    && (terms.minimumInitialDeposit===undefined || (terms.minimumInitialDeposit!==null
      && typeof terms.minimumInitialDeposit==="object" && !Array.isArray(terms.minimumInitialDeposit)
      && Object.keys(terms.minimumInitialDeposit).length===currencies.length
      && Object.entries(terms.minimumInitialDeposit).every(([currency,amount])=>
        currencies.includes(currency) && typeof amount==="string" && /^[0-9]{1,16}(\.\d{1,10})?$/.test(amount))))
    && (terms.minimumBalance===undefined || (terms.minimumBalance!==null && typeof terms.minimumBalance==="object"
      && !Array.isArray(terms.minimumBalance) && Object.entries(terms.minimumBalance).every(([currency,amount])=>
        currencies.includes(currency) && typeof amount==="string" && /^[0-9]{1,16}(\.\d{1,10})?$/.test(amount))))
    && integer(minimumLeverage) && integer(maximumLeverage) && maximumLeverage>=minimumLeverage
    && Array.isArray(leverages) && leverages.length>0 && leverages.every(value=>integer(value) && value>=minimumLeverage && value<=maximumLeverage)
    && integer(maximumAccounts) && maximumAccounts<=100
    && Array.isArray(customerIds) && customerIds.length>0 && customerIds.every(value=>typeof value==="string" && uuid.test(value))
    && (terms.assetClass===undefined || (typeof terms.assetClass==="string" && /^[a-z][a-z_-]{1,29}$/.test(terms.assetClass)))
    && (terms.jurisdiction===undefined ? terms.jurisdictionMaxLeverage===undefined :
      typeof terms.jurisdiction==="string" && /^[A-Z]{2}$/.test(terms.jurisdiction) && integer(terms.jurisdictionMaxLeverage))
    && (terms.commission===undefined || validCommission(terms.commission))
    && (terms.marginModel===undefined ? terms.maintenanceFraction===undefined :
      terms.marginModel==="notional_v1" && typeof terms.maintenanceFraction==="string"
        && /^(0\.[0-9]{1,8}|1)$/.test(terms.maintenanceFraction) && Number(terms.maintenanceFraction)>0);
}

function validConcentration(value:unknown) {
  if (value===undefined) return true;
  const object=(input:unknown):input is Record<string,unknown>=>!!input && typeof input==="object" && !Array.isArray(input);
  const amount=(input:unknown)=>typeof input==="string" && /^[0-9]{1,16}(\.\d{1,10})?$/.test(input);
  const scoped=(input:unknown,keyValid:(key:string)=>boolean)=>input===undefined ||
    (object(input) && Object.entries(input).every(([key,limit])=>keyValid(key) && amount(limit)));
  return object(value) && Object.keys(value).every(key=>["maxGross","maxNet","instruments","assetClasses","groups"].includes(key))
    && amount(value.maxGross) && amount(value.maxNet)
    && scoped(value.instruments,key=>uuid.test(key) && key===key.toLowerCase()) && scoped(value.assetClasses,key=>assetClasses.includes(key))
    && (value.groups===undefined || (object(value.groups) && Object.entries(value.groups).every(([key,group])=>
      /^[a-z][a-z0-9_-]{0,39}$/.test(key) && object(group) && Object.keys(group).length===2 && amount(group.maxGross)
      && Array.isArray(group.instruments) && group.instruments.length>=2 && group.instruments.length<=32
      && new Set(group.instruments).size===group.instruments.length
      && group.instruments.every(id=>typeof id==="string" && uuid.test(id) && id===id.toLowerCase()))));
}

function validMaintenanceBalance(value:unknown,currencies:string[]) {
  if (value===undefined) return true;
  const object=(input:unknown):input is Record<string,unknown>=>!!input && typeof input==="object" && !Array.isArray(input);
  const amounts=(input:unknown)=>object(input) && Object.keys(input).length>0 &&
    Object.entries(input).every(([currency,amount])=>currencies.includes(currency) &&
      typeof amount==="string" && /^[0-9]{1,16}(\.\d{1,10})?$/.test(amount));
  const scoped=(input:unknown,keyValid:(key:string)=>boolean)=>input===undefined ||
    (object(input) && Object.entries(input).every(([key,floors])=>keyValid(key) && amounts(floors)));
  return object(value) && Object.keys(value).every(key=>["effect","account","assetClasses","instruments"].includes(key)) &&
    (value.effect==="warn" || value.effect==="restrict_opening") && amounts(value.account) &&
    currencies.every(currency=>Object.hasOwn(value.account as object,currency)) &&
    scoped(value.assetClasses,key=>assetClasses.includes(key)) && scoped(value.instruments,key=>uuid.test(key));
}

const orderTypes=["market","limit","stop","stop_limit"];
const assetClasses=["forex","metals","energies","indices","stocks","crypto"];
type ProductInstrument={id:string;maxLeverage:number;orderTypes:string[]};

function validProductScope(terms:Record<string,unknown>) {
  if (terms.instruments===undefined) return terms.assetClassLeverage===undefined;
  const members=terms.instruments;
  const caps=terms.assetClassLeverage;
  return terms.assetClass===undefined && terms.marginModel==="notional_v1"
    && Array.isArray(members) && members.length>=1 && members.length<=32
    && members.every(item=>item && typeof item==="object" && Object.keys(item).length===3
      && typeof item.id==="string" && uuid.test(item.id) && item.id===item.id.toLowerCase()
      && integer(item.maxLeverage) && Array.isArray(item.orderTypes) && item.orderTypes.length>0
      && item.orderTypes.every((type:unknown)=>typeof type==="string" && orderTypes.includes(type)))
    && new Set(members.map(item=>item.id)).size===members.length
    && Boolean(caps && typeof caps==="object" && !Array.isArray(caps)
      && Object.entries(caps).every(([asset,cap])=>assetClasses.includes(asset) && integer(cap)));
}

function permitsMember(terms:Record<string,unknown>,id:string,assetClass:string,leverage:number,orderType?:string) {
  const members=terms.instruments as ProductInstrument[]|undefined;
  if (!members) return !terms.assetClass || terms.assetClass===assetClass;
  const member=members.find(entry=>entry.id===id);
  const caps=terms.assetClassLeverage as Record<string,number>;
  return Boolean(member && integer(caps[assetClass]) && leverage<=caps[assetClass] && leverage<=member.maxLeverage
    && (!orderType || member.orderTypes.includes(orderType)));
}

async function productMembers(db:Pool|PoolClient,anchor:string,terms:Record<string,unknown>) {
  const ids=(terms.instruments as ProductInstrument[]|undefined)?.map(member=>member.id) ?? [anchor];
  const {rows}=await db.query(`SELECT i.id,i.symbol,i.asset_class,r.terms AS risk,
      (s.id IS NOT NULL AND t.id IS NOT NULL AND e.id IS NOT NULL) AS authority
    FROM vexel_live.instruments i JOIN vexel_live.effective_trading_versions r ON r.instrument_id=i.id AND r.kind='risk'
    LEFT JOIN vexel_live.effective_trading_versions s ON s.instrument_id=i.id AND s.kind='specification'
    LEFT JOIN vexel_live.effective_trading_versions t ON t.instrument_id=i.id AND t.kind='test_entitlement'
      AND t.terms->>'provider'=s.terms->>'provider' AND t.terms->>'feed'=s.terms->>'feed'
    LEFT JOIN vexel_live.effective_trading_versions e ON e.instrument_id=i.id AND e.kind='execution'
    WHERE i.id=ANY($1::uuid[]) ORDER BY i.symbol`,[ids]);
  return rows.length===ids.length && (!terms.instruments || rows.every(row=>row.authority)) ? rows : [];
}

function validCommission(value:unknown) {
  if (!value || typeof value!=="object" || Array.isArray(value)) return false;
  const terms=value as Record<string,unknown>;
  return Object.keys(terms).length===3 && typeof terms.currency==="string" && currencyCode.test(terms.currency) &&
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

export async function allowsStagingProduct(client:PoolClient,account:string,instrument:string,risk:Record<string,unknown>,orderType?:string) {
  const {rows:[config]}=await client.query(`SELECT vexel_live.current_product_leverage($1,clock_timestamp()) AS leverage,
    v.instrument_id,v.id AS effective,v.terms,a.customer_id,i.asset_class,h.action,
    b.balance>=coalesce((v.terms->'minimumBalance'->>a.currency)::numeric,0) AS balance_floor_met
    FROM vexel_live.staging_account_configurations c LEFT JOIN vexel_live.effective_trading_versions v ON v.id=c.policy_id
    JOIN vexel_live.accounts a ON a.id=c.account_id JOIN vexel_live.instruments i ON i.id=$2
    LEFT JOIN vexel_live.balances b ON b.account_id=$1
    LEFT JOIN vexel_live.staging_product_heads h ON h.product_id=c.policy_id
    WHERE c.account_id=$1`,[account,instrument]);
  return !config || Boolean(config.effective && config.action!=="suspend" &&
    (config.terms.instruments || config.instrument_id===instrument) &&
    permitsLeverage(config.terms,risk,config.leverage) &&
    permitsMember(config.terms,instrument,config.asset_class,config.leverage,orderType) &&
    (!orderType || !config.terms.minimumBalance || config.balance_floor_met) &&
    (!config.terms.jurisdiction || config.terms.jurisdiction===await currentJurisdiction(client,config.customer_id)));
}

export async function initialDepositMet(client:PoolClient,account:string) {
  const {rows:[row]}=await client.query(`SELECT coalesce(
    (vexel_live.staging_initial_deposit($1)->>'met')::boolean,
    NOT EXISTS(SELECT 1 FROM vexel_live.staging_account_configurations c
      JOIN vexel_live.trading_versions p ON p.id=c.policy_id WHERE c.account_id=$1 AND p.terms ? 'minimumInitialDeposit')
  ) AS met`,[account]);
  return row.met===true;
}

/** The caller owns the same account lock used for trade admission and postings. */
export async function recordMaintenanceBalance(client:PoolClient,account:string,instrument:string,actor:string,correlation:string) {
  const {rows:[row]}=await client.query("SELECT vexel_live.staging_maintenance_balance($1,$2) AS assessment",[account,instrument]);
  const assessment=row.assessment;
  if (assessment) await client.query(`INSERT INTO vexel_live.audit_outbox(event_id,kind,actor,correlation,evidence)
    VALUES($1,'staging.account.maintenance_balance.v1',$2,$3,$4)`,[randomUUID(),actor,correlation,{account,...assessment}]);
  return assessment;
}

export class StagingAccounts {
  constructor(private readonly pool:Pool) {}

  async leverageRequests(customer?:string,account?:string) {
    return (await this.pool.query(`SELECT r.id,r.account_id,r.from_leverage,r.to_leverage,r.expires_at,d.reason,d.evidence,
      coalesce(d.status,CASE WHEN r.expires_at<=clock_timestamp() THEN 'expired' ELSE 'requested' END) AS status
      FROM vexel_live.staging_leverage_requests r LEFT JOIN vexel_live.staging_leverage_decisions d ON d.request_id=r.id
      WHERE ($1::uuid IS NULL OR r.requester=$1) AND ($2::uuid IS NULL OR r.account_id=$2)
      ORDER BY r.requested_at DESC,r.id LIMIT 100`,[customer ?? null,account ?? null])).rows;
  }

  async leverageChange(actor:string,role:"customer"|"finance",account:string,correlation:string,
    input:{action:string;id:string;key:string;leverage:string;reason:string}) {
    const {action,id,key,leverage,reason}=input;
    const requesting=action==="request";
    if (!(role==="customer" ? ["request","cancelled"] : ["approved","rejected"]).includes(action)
      || (requesting ? !uuid.test(key) || !/^[1-9]\d{0,8}$/.test(leverage) : !uuid.test(id) || !reason.trim() || reason.length>255))
      return {status:"invalid_request"};
    return this.transaction(async db=>{
      const {rows:[accountRow]}=await db.query(`SELECT a.customer_id,c.policy_id,
        vexel_live.current_product_leverage(a.id,clock_timestamp()) AS leverage,
        p.instrument_id,p.terms FROM vexel_live.accounts a JOIN vexel_live.staging_account_configurations c ON c.account_id=a.id
        JOIN vexel_live.trading_versions p ON p.id=c.policy_id
        WHERE a.id=$1 AND ($2::uuid IS NULL OR a.customer_id=$2) FOR UPDATE OF a`,[account,role==="customer"?actor:null]);
      if (!accountRow || !accountRow.terms || !await this.fixtureAuthority(db)) return {status:"not_found"};
      const {rows:[previous]}=await db.query(`SELECT r.*,d.status,d.reason,(r.expires_at>clock_timestamp()) AS active
        FROM vexel_live.staging_leverage_requests r LEFT JOIN vexel_live.staging_leverage_decisions d ON d.request_id=r.id
        WHERE r.account_id=$1 AND ${requesting ? "r.request_key" : "r.id"}=$2`,[account,requesting?key:id]);
      if (requesting && previous) return previous.to_leverage===Number(leverage)
        ? {status:previous.status ?? (previous.active ? "requested" : "expired"),id:previous.id} : {status:"request_key_conflict"};
      if (!requesting && (!previous || previous.requester===actor && role==="finance"))
        return {status:"not_found"};
      if (previous?.status) return {status:previous.status===action && previous.reason===reason ? action : "already_decided",id};
      if (previous && !previous.active) return {status:"expired",id};
      const target=requesting ? Number(leverage) : previous.to_leverage;
      const evidence:Record<string,unknown>={policyId:accountRow.policy_id,mode:"new_exposure_v1",
        fromLeverage:accountRow.leverage,toLeverage:target};
      if (requesting || action==="approved") {
        if (accountRow.terms.leverageChanges!=="new_exposure_v1" || !accountRow.terms.leverages.includes(target)
          || target===accountRow.leverage || (!requesting && accountRow.leverage!==previous.from_leverage))
          return {status:"leverage_restricted"};
        await db.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,2601))",[accountRow.customer_id]);
        const ids=(accountRow.terms.instruments as ProductInstrument[]|undefined)?.map(member=>member.id) ?? [accountRow.instrument_id];
        await db.query("SELECT id FROM vexel_live.instruments WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE",[ids]);
        const effective=await db.query(`SELECT 1 FROM vexel_live.current_account_eligibility a
          JOIN vexel_live.effective_trading_versions p ON p.id=$2
          LEFT JOIN vexel_live.staging_product_heads h ON h.product_id=p.id
          WHERE a.account_id=$1 AND a.eligible AND h.action IS DISTINCT FROM 'suspend'`,[account,accountRow.policy_id]);
        const members=await productMembers(db,accountRow.instrument_id,accountRow.terms);
        if (!effective.rowCount || !members.length || members.some(member=>!permitsLeverage(accountRow.terms,member.risk,target)
          || !permitsMember(accountRow.terms,member.id,member.asset_class,target))
          || (accountRow.terms.jurisdiction && accountRow.terms.jurisdiction!==await currentJurisdiction(db,accountRow.customer_id)))
          return {status:"configuration_unavailable"};
        if (requesting) {
          const queued=await db.query(`SELECT 1 FROM vexel_live.staging_leverage_requests r
            WHERE r.account_id=$1 AND r.expires_at>clock_timestamp()
              AND NOT EXISTS(SELECT 1 FROM vexel_live.staging_leverage_decisions d WHERE d.request_id=r.id)`,[account]);
          if (queued.rowCount) return {status:"request_pending"};
          const requestId=randomUUID();
          await db.query(`INSERT INTO vexel_live.staging_leverage_requests
            (id,account_id,requester,request_key,from_leverage,to_leverage,expires_at)
            VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '24 hours')`,
          [requestId,account,actor,key,accountRow.leverage,target]);
          await this.audit(db,actor,correlation,"leverage_requested",{id:requestId,account,...evidence});
          return {status:"requested",id:requestId};
        }
        const marks=await executableStagingQuotes(db,ids);
        const report=await reconcileLiveAccount(db,account,marks.map(mark=>mark.quoteId));
        const {rows:[check]}=await db.query(`SELECT NOT EXISTS(SELECT 1 FROM vexel_live.staging_instructions
          WHERE account_id=$1 AND kind<>'protection' AND state IN ('working','armed')) AS clear,
          $2::numeric>=0 AND $3::numeric>=$4::numeric AS sufficient`,
        [account,report.availableMargin,report.equity,report.maintenanceMargin]);
        if (!check.clear) return {status:"pending_orders_block_change"};
        if (!report.reconciled || !check.sufficient) return {status:"portfolio_risk_unavailable_or_breached"};
        Object.assign(evidence,{marks:marks.map(mark=>mark.quoteId),equity:report.equity,initialMargin:report.usedMargin,
          maintenanceMargin:report.maintenanceMargin,availableMargin:report.availableMargin,marginLevel:report.marginLevel});
      }
      await db.query(`INSERT INTO vexel_live.staging_leverage_decisions(request_id,actor,role,status,reason,evidence)
        VALUES($1,$2,$3,$4,$5,$6)`,[id,actor,role,action,reason,evidence]);
      await this.audit(db,actor,correlation,"leverage_"+action,{id,account,reason,...evidence});
      return {status:action,id};
    });
  }

  private async fixtureAuthority(db:PoolClient) {
    return (await db.query("SELECT vexel_live.fixture_evidence_allowed() AS allowed")).rows[0].allowed;
  }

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
    const offers=await Promise.all(rows.map(async ({id,instrumentId,terms})=>{
      if (terms.jurisdiction && terms.jurisdiction!==jurisdiction) return null;
      const members=await productMembers(this.pool,instrumentId,terms);
      const leverages=terms.leverages.filter((value:number)=>members.length && members.every(member=>
        permitsLeverage(terms,member.risk,value) && permitsMember(terms,member.id,member.asset_class,value)));
      return leverages.length ? {id,instrumentId,accountType:terms.accountType,currencies:terms.currencies,leverages,
        marginModel:terms.marginModel ?? "instrument",maintenanceFraction:terms.maintenanceFraction,
        commission:terms.commission,jurisdiction:terms.jurisdiction,leverageChanges:terms.leverageChanges,minimumBalance:terms.minimumBalance,
        minimumInitialDeposit:terms.minimumInitialDeposit,
        maintenanceBalance:terms.maintenanceBalance,
        assetClass:members.length===1 ? members[0].asset_class : undefined,
        instruments:members.map(({id,symbol,asset_class})=>({id,symbol,assetClass:asset_class}))} : null;
    }));
    return offers.filter(offer=>offer!==null);
  }

  async review(actor:string,account:string,correlation:string,decision:string,evidence:string,validUntil:string) {
    if (!["approved","suspended","rejected"].includes(decision) || evidence.trim().length<5 || evidence.length>255
      || (decision==="approved" && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(validUntil)
        || !(Date.parse(validUntil)>Date.now())))) return {status:"invalid_review"};
    return this.transaction(async db=>{
      const {rows:[config]}=await db.query(`SELECT c.*,v.instrument_id,v.terms,a.customer_id FROM vexel_live.accounts a
        JOIN vexel_live.staging_account_configurations c ON c.account_id=a.id
        JOIN vexel_live.trading_versions v ON v.id=c.policy_id WHERE a.id=$1 AND a.customer_id<>$2
        AND NOT EXISTS(SELECT 1 FROM vexel_live.staging_account_closures x WHERE x.account_id=a.id) FOR UPDATE OF a`,[account,actor]);
      if (!config) return {status:"not_found"};
      await db.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,2601))",[config.customer_id]);
      const ids=(config.terms.instruments as ProductInstrument[]|undefined)?.map(member=>member.id) ?? [config.instrument_id];
      await db.query("SELECT id FROM vexel_live.instruments WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE",[ids]);
      const end=decision==="approved" ? validUntil : null;
      if (end) {
        const {rows:risks}=await db.query(`SELECT instrument_id,terms FROM vexel_live.effective_trading_versions
          WHERE instrument_id=ANY($1::uuid[]) AND kind='risk' AND effective_window @> $2::timestamptz`,[ids,end]);
        const product=await db.query(`SELECT 1 FROM vexel_live.effective_trading_versions
          WHERE id=$1 AND effective_window @> $2::timestamptz`,[config.policy_id,end]);
        if (!product.rowCount || risks.length!==ids.length)
          return {status:"configuration_unavailable"};
        for (const risk of risks) {
          if (!await allowsStagingProduct(db,account,risk.instrument_id,risk.terms))
            return {status:"configuration_unavailable"};
        }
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
      const ids=(policy.terms.instruments as ProductInstrument[]|undefined)?.map(member=>member.id) ?? [];
      await db.query("SELECT id FROM vexel_live.instruments WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE",[[policy.instrument_id,...ids]]);
      const {rows:[effective]}=await db.query(`SELECT terms FROM vexel_live.effective_trading_versions
        WHERE id=$1 AND kind='account_product' AND terms->'customerIds' ? $2
        AND NOT EXISTS(SELECT 1 FROM vexel_live.staging_product_heads h WHERE h.product_id=$1 AND h.action='suspend')`,[input.policy,customer]);
      const terms=effective?.terms;
      if (!terms || !terms.currencies.includes(input.currency) || !terms.leverages.includes(leverage))
        return {status:"configuration_unavailable"};
      if ((terms.assetClass && terms.assetClass!==policy.asset_class) ||
        (terms.jurisdiction && terms.jurisdiction!==await currentJurisdiction(db,customer))) return {status:"jurisdiction_or_asset_restricted"};
      const members=await productMembers(db,policy.instrument_id,terms);
      if (!members.length || !members.every(member=>permitsLeverage(terms,member.risk,leverage) &&
        permitsMember(terms,member.id,member.asset_class,leverage)))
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
