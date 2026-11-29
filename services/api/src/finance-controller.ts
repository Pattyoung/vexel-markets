import { BadRequestException, Body, ConflictException, Controller, Get, Injectable, NotFoundException, Param, ParseUUIDPipe, Post } from "@nestjs/common";
import { IsIn, IsISO8601, IsObject, IsString, Length } from "class-validator";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { Roles } from "./auth";
import { Context, type ApiContext } from "./context";
import { audit, Database, lockActor } from "./database";
import { realizeResiduals } from "./rounding";
import { accountConversionPolicy, financeVersion, isCurrency, postFxLegs, settlement } from "./fx";

class Proposal {
  @IsIn(["currency","conversion","entitlement","correction","chart","commission","financing","residual","accounting_assignment","payment_entitlement","rollover_runner","charge_correction","cash_refund","crypto_network","crypto_asset","crypto_wallet","crypto_valuation"]) kind!: string;
  @IsString() @Length(1,120) scope!: string;
  @IsObject() terms!: Record<string,unknown>;
  @IsISO8601({strict:true}) startsAt!: string;
  @IsISO8601({strict:true}) endsAt!: string;
}
class Reason {
  @IsString() @Length(5,500) reason!: string;
}

export interface FxObservation {
  provider: string;
  sourceId: string;
  base: string;
  quote: string;
  bid: string;
  ask: string;
  observedAt: Date;
  effectiveAt: Date;
  quality: "verified" | "rejected";
}

export interface AccountingRateProvider {
  readonly providerId: string;
  observations(signal: AbortSignal): AsyncIterable<{
    entitlementVersion: string;
    observation: FxObservation;
  }>;
}

// Only a trusted adapter may attest verification. Provider credentials and transport stay outside this class.
@Injectable()
export class FxIngestion {
  async observe(client: PoolClient, entitlement: string, observation: FxObservation) {
    const approved = await financeVersion(client,"entitlement",observation.provider);
    if (!approved || approved.id!==entitlement || approved.terms.provider!==observation.provider
      || approved.terms.permission!=="accounting_fx" || !observation.sourceId || observation.sourceId.length>256
      || ![observation.bid,observation.ask].every(price=>/^\d{1,12}(?:\.\d{1,18})?$/.test(price))) {
      throw new BadRequestException("Observation lacks approved accounting entitlement or decimal evidence");
    }
    const {provider,sourceId,base,quote,bid,ask,observedAt,effectiveAt,quality} = observation;
    const input = [entitlement,provider,sourceId,base,quote,bid,ask,observedAt,effectiveAt,quality];
    const { rows: [inserted] } = await client.query(`INSERT INTO vexel.fx_observations
      (id,entitlement_id,provider,source_id,base,quote,bid,ask,observed_at,effective_at,quality)
      VALUES ($11,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (entitlement_id,source_id) DO NOTHING RETURNING id`,
    [...input,randomUUID()]);
    if (inserted) return inserted.id as string;
    const { rows: [existing] } = await client.query(`SELECT id FROM vexel.fx_observations
      WHERE entitlement_id=$1 AND provider=$2 AND source_id=$3 AND base=$4 AND quote=$5 AND bid=$6 AND ask=$7
        AND observed_at=$8 AND effective_at=$9 AND quality=$10`,input);
    if (!existing) throw new ConflictException("Rate observation conflicts with existing source evidence");
    return existing.id as string;
  }
}

@Controller("admin/finance-authority")
export class FinanceController {
  constructor(private readonly db: Database) {}

  @Roles("catalog")
  @Post("versions")
  propose(@Context() ctx: ApiContext,@Body() input: Proposal) {
    if (input.kind==="crypto_wallet" && (
      Object.keys(input.terms).some(key=>!["xpub","payoutAddress","hotLimitUnits","maxFeeUnits","feeTreatment"].includes(key)) ||
      typeof input.terms.xpub!=="string" || !/^xpub[1-9A-HJ-NP-Za-km-z]{107}$/.test(input.terms.xpub) ||
      (input.terms.payoutAddress!==undefined && !/^0x[0-9a-f]{40}$/i.test(String(input.terms.payoutAddress))) ||
      ["hotLimitUnits","maxFeeUnits"].some(key=>input.terms[key]!==undefined && !/^[1-9][0-9]{0,77}$/.test(String(input.terms[key]))) ||
      (input.terms.feeTreatment!==undefined && input.terms.feeTreatment!=="broker_pays")
    )) throw new BadRequestException("Wallet proposal must contain a public derivation branch and supported public policy fields");
    if ((input.kind==="accounting_assignment" && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.scope))
        || (input.kind==="currency" && !isCurrency(input.scope))
        || (input.kind==="conversion" && !isCurrency(input.scope) && !/^[a-z][a-z0-9_-]{1,79}:[A-Z]{3}$/.test(input.scope)) ||
        ![input.startsAt,input.endsAt].every(t=>/(?:Z|[+-]\d{2}:\d{2})$/.test(t)) ||
        !(Date.parse(input.startsAt)<Date.parse(input.endsAt))) throw new BadRequestException("Invalid finance scope or window");
    return this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      const id=randomUUID();
      await client.query("INSERT INTO vexel.finance_versions VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [id,input.kind,input.scope,input.terms,input.startsAt,input.endsAt,ctx.actor.id]);
      await audit(client,ctx.actor.id,"finance_version.proposed","finance_version",id,ctx.correlation,{kind:input.kind,scope:input.scope});
      return {id,status:"proposed"};
    });
  }

  private async transition(ctx: ApiContext,id: string,reason: string,review: boolean) {
    try {
      return await this.db.transaction(async client=>{
        await lockActor(client,ctx.actor);
        if (!(await client.query("SELECT id FROM vexel.finance_versions WHERE id=$1",[id])).rowCount) throw new NotFoundException();
        await client.query(review
          ? "INSERT INTO vexel.finance_approvals (version_id,reviewer) VALUES ($1,$2)"
          : "INSERT INTO vexel.finance_activations (version_id,activator) VALUES ($1,$2)",[id,ctx.actor.id]);
        const status = review ? "reviewed" : "activated";
        await audit(client,ctx.actor.id,"finance_version."+status,"finance_version",id,ctx.correlation,{reason});
        return {id,status};
      });
    } catch (error) {
      if (["23505","23503","23514","P0001"].includes((error as {code?:string}).code ?? "")) throw new ConflictException("Finance authority transition conflicts");
      throw error;
    }
  }

  @Roles("finance")
  @Post("versions/:id/review")
  review(@Context() ctx: ApiContext,@Param("id",new ParseUUIDPipe()) id: string,@Body() input: Reason) {
    return this.transition(ctx,id,input.reason,true);
  }

  @Roles("operations")
  @Post("versions/:id/activate")
  activate(@Context() ctx: ApiContext,@Param("id",new ParseUUIDPipe()) id: string,@Body() input: Reason) {
    return this.transition(ctx,id,input.reason,false);
  }

  @Roles("operations")
  @Post("versions/:id/post-correction")
  async correct(@Context() ctx: ApiContext,@Param("id",new ParseUUIDPipe()) id: string) {
    return this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      const {rows:[authority]}=await client.query(`SELECT id,scope,terms FROM vexel.finance_versions
        WHERE id=$1 AND kind='correction'`,[id]);
      if (!authority) throw new NotFoundException("Correction authority not found");
      const {rows:[original]}=await client.query(`SELECT s.*,o.account_id
        FROM vexel.fx_settlements s JOIN vexel.execution_fills f ON f.id=s.execution_id
        JOIN vexel.order_decisions o ON o.id=f.order_id JOIN vexel.trading_accounts a ON a.id=o.account_id
        WHERE s.execution_id::text=$1 FOR UPDATE OF a`,[authority.scope]);
      if (!original) throw new NotFoundException("Original settlement not found");
      const {rows:[previous]}=await client.query("SELECT id FROM vexel.fx_corrections WHERE execution_id=$1",[original.execution_id]);
      if (previous) {
        if (previous.id!==id) throw new ConflictException("Settlement already corrected");
        return {id,status:"posted",mode:"demo"};
      }
      const approved=await financeVersion(client,"correction",authority.scope);
      const policy=await accountConversionPolicy(client,original.account_id,original.account_currency);
      const cutoff=typeof authority.terms.cutoff==="string" ? new Date(authority.terms.cutoff) : new Date(NaN);
      const {rows:[clock]}=await client.query<{at:Date}>("SELECT clock_timestamp() AS at");
      if (approved?.id!==id || !policy || policy.id!==authority.terms.policyId || !Number.isFinite(cutoff.getTime()) || cutoff>clock.at) {
        throw new ConflictException("Correction requires effective approval and a governed cutoff");
      }
      const next=await settlement(client,policy,original.profit_currency,original.account_currency,original.raw_profit,cutoff);
      if (!next || next.functional.to!==original.functional_currency) throw new ConflictException("Replacement settlement unavailable");
      await client.query(`INSERT INTO vexel.fx_corrections (id,execution_id,account_profit,original_profit,functional_profit,evidence)
        VALUES ($1,$2,$3,$4,$5,$6)`,[id,original.execution_id,next.account.amount,next.original.amount,next.functional.amount,next]);
      await client.query(`INSERT INTO vexel.fx_correction_journals (correction_id,phase,leg,book,currency,debit,credit,amount)
        SELECT $1,'reversal',leg,book,currency,credit,debit,amount FROM vexel.fx_journals WHERE execution_id=$2`,
      [id,original.execution_id]);
      await postFxLegs(client,id,next,true);
      await audit(client,ctx.actor.id,"fx.corrected","execution",original.execution_id,ctx.correlation,{correctionId:id,policyId:policy.id});
      return {id,status:"posted",mode:"demo"};
    });
  }

  @Roles("finance","auditor","operations")
  @Get("reconciliation")
  async reconcile() {
    const {rows} = await this.db.pool.query(`SELECT execution_id AS "executionId",leg,expected_amount::text AS expected,
      posted_amount::text AS posted FROM vexel.fx_settlement_exceptions ORDER BY execution_id,leg LIMIT 100`);
    const currencyBreaks = await this.db.pool.query(`SELECT currency,liability::text,control::text,
      settlement::text,broker_offset::text FROM vexel.cash_currency_exceptions ORDER BY currency LIMIT 100`);
    const correctionBreaks = await this.db.pool.query(`SELECT correction_id AS "correctionId",execution_id AS "executionId",
      leg,phase,expected_amount::text AS expected,posted_amount::text AS posted FROM vexel.fx_correction_exceptions
      ORDER BY correction_id,phase,leg LIMIT 100`);
    const evidenceBreaks = await this.db.pool.query(`SELECT execution_id AS "executionId",correction_id AS "correctionId",leg,reason
      FROM vexel.fx_evidence_exceptions ORDER BY execution_id,correction_id,leg LIMIT 100`);
    const chargeBreaks=await this.db.pool.query(`SELECT id,leg,'journal_mismatch' AS reason FROM vexel.charge_journal_exceptions
      UNION ALL SELECT id,kind,'calculation_mismatch' FROM vexel.charge_calculation_exceptions
      UNION ALL SELECT id,leg,reason FROM vexel.charge_fx_evidence_exceptions ORDER BY 1,2 LIMIT 100`);
    const executions=await this.db.pool.query(`SELECT execution_id AS "executionId",position_id AS "positionId",reason
      FROM vexel.execution_reconstruction_exceptions ORDER BY execution_id,reason LIMIT 100`);
    const rounding=await this.db.pool.query(`SELECT b.id,b.amount::text,b.carry_numerator::text AS "carryN",b.carry_denominator::text AS "carryD",
      v.terms->>'accountingPrecision' AS precision,
      prior.carry_numerator::text AS n,prior.carry_denominator::text AS d,
      coalesce((SELECT jsonb_agg(jsonb_build_object('n',c.evidence->'account'->>'residualNumerator',
        'd',c.evidence->'account'->>'residualDenominator')) FROM vexel.rounding_inputs i
        JOIN vexel.trade_charges c ON c.id=i.charge_id WHERE i.batch_id=b.id),'[]'::jsonb) AS inputs
      FROM vexel.rounding_batches b JOIN vexel.finance_versions v ON v.id=b.currency_version
      LEFT JOIN LATERAL (SELECT carry_numerator,carry_denominator FROM vexel.rounding_batches
        WHERE chart_id=b.chart_id AND currency=b.currency AND sequence<b.sequence ORDER BY sequence DESC LIMIT 1) prior ON true
      ORDER BY b.sequence DESC LIMIT 100`);
    const roundingExceptions=rounding.rows.flatMap(row=>{
      const expected=realizeResiduals({n:row.n ?? "0",d:row.d ?? "1"},row.inputs,Number(row.precision));
      return !row.inputs.length || row.amount!==expected.amount || row.carryN!==expected.carryN || row.carryD!==expected.carryD
        ? [{id:row.id,reason:"rounding_batch_mismatch"}] : [];
    });
    return {mode:"demo",roundingExceptions,executionExceptions:executions.rows,
      reconciled:executions.rows.length===0 && roundingExceptions.length===0 && rows.length===0 && currencyBreaks.rowCount===0 && correctionBreaks.rowCount===0
      && evidenceBreaks.rowCount===0 && chargeBreaks.rowCount===0,chargeExceptions:chargeBreaks.rows,
      exceptions:rows,cashExceptions:currencyBreaks.rows,correctionExceptions:correctionBreaks.rows,evidenceExceptions:evidenceBreaks.rows};
  }
}
