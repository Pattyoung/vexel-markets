import { BadRequestException, ConflictException, Controller, Get, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Query } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { Roles } from "./auth";
import { Context, type ApiContext } from "./context";
import { audit, Database, lockActor } from "./database";
import { prepareCharge } from "./charges";
import { reconcileValuation } from "./valuation-reconciliation";
import { accountConversionPolicy, convert, type FinanceVersion, financeVersion, isCurrency } from "./fx";

export interface VerifiedPayment {
  transaction: string;
  account: string;
  direction: "deposit" | "withdrawal" | "refund";
  currency: string;
  amount: string;
  network?: string;
  blockchainTransaction?: string;
  evidence: Record<string, unknown>;
}

export interface PaymentEvidenceAdapter {
  readonly provider: string;
  verify(transaction: string): Promise<VerifiedPayment | undefined>;
}

@Injectable()
export class PaymentEvidenceService {
  constructor(private readonly db: Database) {}

  async ingest(adapter: PaymentEvidenceAdapter, transaction: string) {
    const proof=await adapter.verify(transaction);
    if (!proof || proof.transaction!==transaction) throw new BadRequestException("Payment has no verified source evidence");
    return this.db.transaction(client=>this.record(client,adapter.provider,proof));
  }

  // Internal callers verify the evidence before writing it under their transaction.
  async record(client:PoolClient,provider:string,proof:VerifiedPayment) {
    const transaction=proof.transaction;
    if (!isCurrency(proof.currency) || !/^(?:0|[1-9]\d{0,15})(?:\.\d{1,12})?$/.test(proof.amount)
      || !/[1-9]/.test(proof.amount) || !transaction || transaction.length>220
      || Boolean(proof.network)!==Boolean(proof.blockchainTransaction)) {
      throw new BadRequestException("Payment has no verified currency, value or source evidence");
    }
    const permission=await financeVersion(client,"payment_entitlement",provider);
    if (!permission || permission.terms.provider!==provider || permission.terms.environment!=="demo") {
      throw new ConflictException("Payment adapter is unavailable");
    }
    const data=[permission.id,provider,transaction,proof.network ?? null,proof.blockchainTransaction ?? null,
      proof.account,proof.direction,proof.currency,proof.amount,proof.evidence];
    const {rows:[created]}=await client.query(`INSERT INTO vexel.payment_evidence
      (id,entitlement_id,provider,provider_transaction,network,blockchain_transaction,account_id,direction,currency,amount,evidence)
      VALUES ($11,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (provider,provider_transaction) DO NOTHING RETURNING id`,[...data,randomUUID()]);
    if (created) return created.id as string;
    const {rows:[existing]}=await client.query(`SELECT id FROM vexel.payment_evidence WHERE entitlement_id=$1 AND provider=$2 AND provider_transaction=$3
      AND network IS NOT DISTINCT FROM $4 AND blockchain_transaction IS NOT DISTINCT FROM $5
      AND account_id=$6 AND direction=$7 AND currency=$8 AND amount=$9 AND evidence=$10`,data);
    if (!existing) throw new ConflictException("Payment reference conflicts with verified evidence");
    return existing.id as string;
  }
}

export async function postEntityCash(client: PoolClient, op: {id:string;kind:string;sourceId:string|null;destinationId:string|null;
  currency:string;createdAt:Date;amount:string}, payment: string | undefined) {
  const anchor=op.sourceId ?? op.destinationId;
  const {rows}=await client.query<{account_id:string;entity:string;account_type:string}>(`SELECT account_id,entity,account_type FROM vexel.accounting_assignments
    WHERE account_id=ANY($1::uuid[])`,[[op.sourceId,op.destinationId].filter(Boolean)]);
  if (!rows.length) {
    if (payment) throw new BadRequestException("Payment requires an assigned account");
    return;
  }
  if (op.kind==="transfer" && (rows.length!==2 || rows[0].entity!==rows[1].entity || payment)) {
    throw new ConflictException("Transfer requires two accounts in the same entity");
  }
  if (op.kind!=="transfer") {
    if (!payment) throw new BadRequestException("Verified payment evidence is required");
    const match=await client.query(`INSERT INTO vexel.payment_consumptions (payment_id,operation_id)
      SELECT p.id,$2 FROM vexel.payment_evidence p JOIN vexel.effective_finance_versions v ON v.id=p.entitlement_id
      WHERE p.id=$1 AND p.account_id=$3 AND p.direction=$4 AND p.currency=$5 AND p.amount=$6
        AND p.verified_at<=(SELECT created_at FROM vexel.operations WHERE id=$2) AND v.kind='payment_entitlement' AND v.terms->>'environment'='demo'
      ON CONFLICT DO NOTHING`,[payment,op.id,anchor,op.kind,op.currency,op.amount]);
    if (!match.rowCount) throw new ConflictException("Payment evidence is unavailable or already consumed");
  }
  const source={operationId:op.id,paymentId:payment};
  const liability=(account:string|null)=>account
    ? rows.find(row=>row.account_id===account)?.account_type==="cash" ? "customerCash" : "customerTrading"
    : "customerClearing";
  const sql=`SELECT vexel.post_entity_pair($1,$2,$3,$4,$5,$6,(SELECT created_at FROM vexel.operations WHERE id=$3),$7,$8,$9,$10,$11,$12)`;
  await client.query(sql,[anchor,"cash",op.id,"customer","customer",op.currency,liability(op.sourceId),
    liability(op.destinationId),op.sourceId,op.destinationId,op.amount,source]);
  if (op.kind!=="transfer") {
    const [debit,credit]=op.kind==="deposit" ? ["paymentClearing","depositLiability"] : ["withdrawalLiability","paymentClearing"];
    await client.query(sql,[anchor,"cash",op.id,"broker","broker",op.currency,debit,credit,null,null,op.amount,source]);
  }
}

function dates(from?: string,to?:string) {
  if ((from && !Number.isFinite(Date.parse(from))) || (to && !Number.isFinite(Date.parse(to))) ||
      (from && to && Date.parse(from)>=Date.parse(to))) throw new BadRequestException("Invalid reporting interval");
  return [from ?? null,to ?? null];
}

const ledgerColumns=`entity,chart_id AS "chartId",event_type AS "eventType",event_id AS "eventId",leg,book,currency,
  effective_at AS "effectiveAt",side,code,account_id AS "accountId",amount::text,source`;
const interval=`($2::timestamptz IS NULL OR effective_at >= $2) AND ($3::timestamptz IS NULL OR effective_at < $3)`;

@Controller()
export class EntityAccountingController {
  constructor(private readonly db: Database) {}

  @Roles("finance","auditor","operations")
  @Get("admin/entity-accounting/:entity/ledger")
  async ledger(@Param("entity") entity:string,@Query("from") from?:string,@Query("to") to?:string,@Query("currency") currency?:string) {
    const {rows}=await this.db.pool.query(`SELECT ${ledgerColumns} FROM vexel.entity_ledger_lines WHERE entity=$1 AND ${interval}
      AND ($4::text IS NULL OR currency=$4) ORDER BY effective_at DESC,id DESC,side LIMIT 501`,[entity,...dates(from,to),currency ?? null]);
    return {mode:"demo",rows:rows.slice(0,500),truncated:rows.length>500};
  }

  @Roles("finance","auditor","operations")
  @Get("admin/entity-accounting/:entity/trial-balance")
  async trial(@Param("entity") entity:string,@Query("from") from?:string,@Query("to") to?:string,@Query("currency") currency?:string) {
    const {rows}=await this.db.pool.query(`SELECT book,currency,code,
      coalesce(sum(amount) FILTER (WHERE side='debit'),0)::text AS debits,
      coalesce(sum(amount) FILTER (WHERE side='credit'),0)::text AS credits
      FROM vexel.entity_ledger_lines WHERE entity=$1 AND ${interval} AND ($4::text IS NULL OR currency=$4)
      GROUP BY book,currency,code ORDER BY book,currency,code`,[entity,...dates(from,to),currency ?? null]);
    return {mode:"demo",entity,rows};
  }

  @Roles("finance","auditor","operations")
  @Get("admin/entity-accounting/:entity/reconciliation")
  async reconcile(@Param("entity") entity:string) {
    const {rows}=await this.db.pool.query(`SELECT source_id AS "sourceId",currency,reason,expected,actual
      FROM vexel.entity_reconciliation_exceptions WHERE entity=$1 ORDER BY source_id,reason LIMIT 501`,[entity]);
    return {mode:"demo",entity,reconciled:rows.length===0,exceptions:rows.slice(0,500),truncated:rows.length>500};
  }

  @Roles("finance","auditor","operations")
  @Get("admin/entity-accounting/valuation/:account")
  async valuation(@Param("account",new ParseUUIDPipe()) account:string) {
    return this.db.transaction(async client=>{
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const result=await reconcileValuation(client,account);
      if (!result) throw new NotFoundException("Assigned account not found");
      return result;
    });
  }

  @Roles("operations")
  @Post("admin/entity-accounting/corrections/:id")
  async correctCharge(@Context() ctx:ApiContext,@Param("id",new ParseUUIDPipe()) id:string) {
    return this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      const {rows:[fact]}=await client.query(`SELECT v.terms AS authority,c.*,r.terms AS rule,r.id AS original_rule,a.entity
        FROM vexel.finance_versions v JOIN vexel.trade_charges c ON c.id::text=v.scope
        JOIN vexel.trading_accounts account ON account.id=c.account_id
        JOIN vexel.accounting_assignments a ON a.account_id=account.id
        JOIN vexel.finance_versions r ON r.id=c.rule_id WHERE v.id=$1 AND v.kind='charge_correction'
        FOR UPDATE OF account`,[id]);
      if (!fact) throw new NotFoundException("Charge correction or assigned account not found");
      const {rows:[previous]}=await client.query("SELECT id FROM vexel.charge_corrections WHERE charge_id=$1",[fact.id]);
      if (previous) {
        if (previous.id!==id) throw new ConflictException("Charge already corrected");
        return {id,status:"posted",mode:"demo"};
      }
      const permission=await financeVersion(client,"charge_correction",fact.id);
      const {raw,cutoff,policyId}=fact.authority;
      const at=new Date(typeof cutoff==="string" ? cutoff : "");
      const {rows:[clock]}=await client.query<{now:Date}>("SELECT clock_timestamp() AS now");
      if (permission?.id!==id || typeof raw!=="string" || !/^-?\d{1,18}(?:\.\d{1,30})?$/.test(raw)
        || (fact.kind==="commission" && !raw.startsWith("-") && /[1-9]/.test(raw))
        || !Number.isFinite(at.getTime()) || at>clock.now) throw new ConflictException("Correction approval or inputs are unavailable");
      const conversion=await accountConversionPolicy(client,fact.account_id,fact.account_currency);
      const plan=conversion && await prepareCharge(client,{id:fact.original_rule,terms:fact.rule},fact.kind,fact.account_currency,raw,
        {originalChargeId:fact.id},at,conversion);
      if (!plan || plan.fx.policyId!==policyId) throw new ConflictException("Approved correction FX is unavailable");
      await client.query(`INSERT INTO vexel.charge_corrections (id,charge_id,replacement_delta,replacement)
        VALUES ($1,$2,$3,$4)`,[id,fact.id,plan.fx.account.amount,plan.fx]);
      await client.query(`INSERT INTO vexel.entity_journals (entity,chart_id,event_type,event_id,leg,book,currency,effective_at,
        debit_code,credit_code,debit_account,credit_account,amount,source)
        SELECT j.entity,$3,'charge_reversal',$1,j.leg,j.book,j.currency,c.effective_at,
          j.credit_code,j.debit_code,j.credit_account,j.debit_account,j.amount,jsonb_build_object('originalJournalId',j.id,'originalChargeId',$2::uuid)
        FROM vexel.entity_journals j JOIN vexel.charge_corrections c ON c.id=$1 WHERE j.event_id=$2 AND j.event_type=$4`,
      [id,fact.id,plan.chartId,fact.kind]);
      const positive=!raw.startsWith("-");
      const income=fact.kind==="commission" ? "commission" : fact.rule.category==="swap"
        ? (positive ? "swapExpense" : "swapIncome") : (positive ? "financingExpense" : "financingIncome");
      for (const [leg,book,evidence,debit,credit] of [
        ["account","customer",plan.fx.account,"customerClearing","customerTrading"],
        ["original","broker",plan.fx.original,income,"fxClearing"],
        ["functional","functional",plan.fx.functional,"functionalReporting","fxClearing"],
      ] as const) {
        await client.query(`SELECT vexel.post_entity_pair($1,'charge_replacement',r.id,$3,$4,$5,r.effective_at,$6,$7,
          $8,$9,abs($10::numeric),$11) FROM vexel.charge_corrections r WHERE r.id=$2 AND $10::numeric<>0`,
        [fact.account_id,id,leg,book,evidence.to,positive ? debit : credit,positive ? credit : debit,
          leg==="account" && !positive ? fact.account_id : null,leg==="account" && positive ? fact.account_id : null,
          evidence.amount,{originalChargeId:fact.id,correctionId:id,conversion:evidence}]);
      }
      await audit(client,ctx.actor.id,"charge.corrected","trade_charge",fact.id,ctx.correlation,{correctionId:id});
      return {id,status:"posted",mode:"demo"};
    });
  }

  @Roles("operations")
  @Post("admin/entity-accounting/refunds/:id")
  async refund(@Context() ctx:ApiContext,@Param("id",new ParseUUIDPipe()) id:string) {
    return this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      const {rows:[source]}=await client.query(`SELECT v.terms,o.id,o.destination_id AS account,o.currency,o.amount::text
        FROM vexel.finance_versions v JOIN vexel.operations o ON o.id::text=v.scope
        JOIN vexel.trading_accounts a ON a.id=o.destination_id JOIN vexel.accounting_assignments x ON x.account_id=a.id
        WHERE v.id=$1 AND v.kind='cash_refund' AND o.kind='deposit' FOR UPDATE OF a`,[id]);
      if (!source) throw new NotFoundException("Approved deposit refund not found");
      const {rows:[previous]}=await client.query("SELECT id FROM vexel.cash_refunds WHERE deposit_id=$1",[source.id]);
      if (previous) {
        if (previous.id!==id) throw new ConflictException("Deposit already refunded");
        return {id,status:"posted",mode:"demo"};
      }
      const approval=await financeVersion(client,"cash_refund",source.id);
      const paymentId=source.terms.paymentId;
      if (approval?.id!==id || typeof paymentId!=="string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(paymentId)) {
        throw new ConflictException("Refund approval or verified reference is unavailable");
      }
      const {rows:[funds]}=await client.query(`SELECT b.balance-coalesce(r.reserved,0)>=$2::numeric AND NOT EXISTS (
        SELECT 1 FROM vexel.execution_positions WHERE account_id=$1 AND remaining_lots<>0
      ) AS available FROM vexel.effective_account_balances b LEFT JOIN vexel.crypto_reserved_balances r USING(account_id) WHERE b.account_id=$1`,[source.account,source.amount]);
      if (!funds?.available) throw new ConflictException("Account cannot fund the refund");
      const evidence=await client.query(`INSERT INTO vexel.cash_refunds (id,deposit_id,evidence_id,account_id,currency,amount)
        SELECT $1,$2,p.id,p.account_id,p.currency,p.amount FROM vexel.payment_evidence p
        JOIN vexel.effective_finance_versions a ON a.id=p.entitlement_id
        JOIN vexel.payment_consumptions c ON c.operation_id=$2 JOIN vexel.payment_evidence original ON original.id=c.payment_id
        WHERE p.id=$3 AND p.direction='refund' AND p.account_id=$4 AND p.currency=$5 AND p.amount=$6
          AND p.provider=original.provider AND p.evidence->>'originalProviderTransaction'=original.provider_transaction`,
      [id,source.id,paymentId,source.account,source.currency,source.amount]);
      if (!evidence.rowCount) throw new ConflictException("Refund has no matching verified payment");
      await client.query(`INSERT INTO vexel.entity_journals (entity,chart_id,event_type,event_id,leg,book,currency,effective_at,
        debit_code,credit_code,debit_account,credit_account,amount,source)
        SELECT j.entity,v.id,'cash_refund',r.id,j.leg,j.book,j.currency,r.effective_at,
          j.credit_code,j.debit_code,j.credit_account,j.debit_account,j.amount,
          jsonb_build_object('originalJournalId',j.id,'operationId',r.deposit_id,'paymentId',r.evidence_id)
        FROM vexel.cash_refunds r JOIN vexel.entity_journals j ON j.event_type='cash' AND j.event_id=r.deposit_id
        JOIN vexel.effective_finance_versions v ON v.kind='chart' AND v.scope=j.entity WHERE r.id=$1`,[id]);
      await audit(client,ctx.actor.id,"cash.refunded","operation",source.id,ctx.correlation,{refundId:id,paymentId});
      return {id,status:"posted",mode:"demo"};
    });
  }

  @Roles("customer")
  @Get("accounts/:account/statement")
  async statement(@Context() ctx:ApiContext,@Param("account",new ParseUUIDPipe()) account:string,@Query("from") from?:string,@Query("to") to?:string) {
    const {rows}=await this.db.pool.query(`SELECT ${ledgerColumns} FROM vexel.entity_ledger_lines WHERE account_id=$1 AND ${interval}
      AND EXISTS (SELECT 1 FROM vexel.trading_accounts a JOIN vexel.customers c ON c.id=a.customer_id
      WHERE a.id=$1 AND c.user_id=$4) ORDER BY effective_at DESC,id DESC LIMIT 501`,[account,...dates(from,to),ctx.actor.id]);
    return {mode:"demo",rows:rows.slice(0,500),truncated:rows.length>500};
  }
}


export type SpreadPosting = { original: NonNullable<Awaited<ReturnType<typeof convert>>>; functional: NonNullable<Awaited<ReturnType<typeof convert>>> };

export async function prepareSpread(client: PoolClient, policy: FinanceVersion, profit: string, functional: string,
  quote: string, side: "buy"|"sell", lots: string, size: string, at: Date): Promise<SpreadPosting | undefined> {
  const {rows:[fact]}=await client.query(`SELECT trim_scale((CASE WHEN $2='buy' THEN q.ask-(r.normalized->>'ask')::numeric
    ELSE (r.normalized->>'bid')::numeric-q.bid END)*$3::numeric*$4::numeric)::text AS raw
    FROM vexel.broker_quotes q JOIN vexel.reference_ticks r ON r.id=q.reference_id WHERE q.id=$1`,[quote,side,lots,size]);
  if (!fact?.raw) return undefined;
  const original=await convert(client,policy,profit,profit,fact.raw,at);
  if (!original) return undefined;
  const broker=await convert(client,policy,profit,functional,original.amount,at);
  return broker ? {original,functional:broker} : undefined;
}

export async function postEntitySpread(client: PoolClient, account: string, execution: string, plan: SpreadPosting) {
  for (const [leg,book,value] of [["original","broker",plan.original],["functional","functional",plan.functional]] as const) {
    await client.query(`SELECT vexel.post_entity_pair($1,'spread',f.id,$3,$4,$5,f.executed_at,
      CASE WHEN $6::numeric>0 THEN 'dealingProfit' ELSE 'spread' END,
      CASE WHEN $6::numeric>0 THEN 'spread' ELSE 'dealingProfit' END,NULL,NULL,abs($6::numeric),$7)
      FROM vexel.execution_fills f WHERE f.id=$2 AND $6::numeric<>0`,[account,execution,leg,book,value.to,value.amount,value]);
  }
}
