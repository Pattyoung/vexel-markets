import { Inject, Injectable, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { postEntitySpread, type SpreadPosting } from "../entity-accounting";
import { postCharge, type ChargePlan } from "../charges";
import { postFx, type FxSettlement } from "../fx";
import { audit } from "../database";
import { atoms } from "../market/pricing";
import { DealingBook } from "../dealing/book";

export const EXECUTION_POLICY = Symbol("EXECUTION_POLICY");

export interface Position {
  position_version: number;
  contract_version: string;
  remaining_lots: string;
}

export interface ExecutionRequest {
  account: string;
  instrument: string;
  quote: string;
  price: string;
  side: "buy" | "sell";
  lots: string;
  positionId?: string;
}

export interface ApprovedPlan {
  contractVersion: string;
  policyVersion: string;
  entitlementVersion: string;
  riskVersion?: string;
  remainingMargin: string;
  realizedPnl: string;
  commissionAmount?: string;
  fx?: FxSettlement;
  fee?: ChargePlan;
  spreadPosting?: SpreadPosting;
  postings?: Record<"customer" | "broker", { debit: string; credit: string }>;
}

// The evaluator must use this transaction for policy, permissions, session and risk checks,
// including any locks needed for limits shared across accounts.
export type ProductExposureRejection="product_exposure_unavailable"|"product_gross_limit"|"product_net_limit"|
  "product_instrument_limit"|"product_asset_class_limit"|"product_correlated_group_limit";

export interface ExecutionPolicy {
  evaluate(client: PoolClient, request: Readonly<ExecutionRequest>, position: Readonly<Position> | undefined):
    Promise<ApprovedPlan | "risk_rejected" | "fx_conversion_unavailable" | "pending_margin_reserved" | "margin_evidence_unavailable" |
      "account_portfolio_unavailable" | "account_portfolio_limit" | "insufficient_account_portfolio_margin" | ProductExposureRejection | undefined>;
}

export interface PreparedFill {
  request: ExecutionRequest;
  plan: ApprovedPlan;
  positionId: string;
  version: number;
  delta: string;
  remaining: string;
}

export interface ExecutionPersistence<Result=unknown> {
  position(client:PoolClient,request:ExecutionRequest):Promise<Position|undefined>;
  commit(client:PoolClient,fill:PreparedFill,executionId:string,orderId:string,actor:string,correlation:string):Promise<Result>;
}

@Injectable()
export class ExecutionWriter {
  constructor(@Inject(DealingBook) private readonly dealing: DealingBook|undefined,
    @Optional() @Inject(EXECUTION_POLICY) private readonly policy?: ExecutionPolicy) {}

  async prepare(client: PoolClient, request: ExecutionRequest, displayedPrice: string, persistence?:ExecutionPersistence): Promise<PreparedFill | string> {
    if (!this.policy) return "execution_policy_unavailable";
    if (atoms(request.price) !== atoms(displayedPrice)) return "requested_price_unavailable";
    const delta = request.side === "buy" ? request.lots : `-${request.lots}`;
    const position = persistence ? await persistence.position(client,request) : (await client.query<Position>(`
      SELECT position_version,contract_version,remaining_lots::text FROM vexel.execution_positions
      WHERE position_id=$1 AND account_id=$2 AND instrument_id=$3 AND remaining_lots<>0`,
    [request.positionId ?? null, request.account, request.instrument])).rows[0];
    if (request.positionId && !position) return "invalid_position";
    const { rows: [quantity] } = await client.query<{ remaining: string; valid: boolean }>(`
      SELECT ($1::numeric+$2::numeric)::text AS remaining,
        ($1::numeric=0 OR (sign($1::numeric)<>sign($2::numeric) AND abs($2::numeric)<=abs($1::numeric))) AS valid`,
    [position?.remaining_lots ?? "0", delta]);
    if (!quantity.valid) return "invalid_position";
    const plan = await this.policy.evaluate(client, request, position);
    if (!plan) return "execution_policy_unavailable";
    if (typeof plan === "string") return plan;
    if (!/^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,10})?$/.test(plan.remainingMargin)
        || !(persistence ? /^-?(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,10})?$/ : /^-?(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,2})?$/).test(plan.realizedPnl)) {
      throw new Error("Invalid decimal in execution policy result");
    }
    if (position && position.contract_version !== plan.contractVersion) return "execution_policy_unavailable";
    return { request, plan, positionId: request.positionId ?? randomUUID(),
      version: (position?.position_version ?? 0) + 1, delta, remaining: quantity.remaining };
  }

  async commit(client: PoolClient, fill: PreparedFill, orderId: string, actor: string, correlation: string): Promise<Record<string,unknown>>;
  async commit<Result>(client: PoolClient, fill: PreparedFill, orderId: string, actor: string, correlation: string, persistence:ExecutionPersistence<Result>): Promise<Result>;
  async commit(client: PoolClient, fill: PreparedFill, orderId: string, actor: string, correlation: string, persistence?:ExecutionPersistence) {
    const { request, plan, positionId, version, delta, remaining } = fill;
    const executionId = randomUUID();
    if (persistence) return persistence.commit(client,fill,executionId,orderId,actor,correlation);
    if (!this.dealing) throw new Error("Execution persistence is required");
    const { rows: [execution] } = await client.query(`
      INSERT INTO vexel.execution_fills (id,order_id,position_id,position_version,contract_version,execution_policy_version,
        entitlement_version,quote_id,price,delta_lots,remaining_lots,remaining_margin,realized_pnl,risk_version_id,fx_settlement_required,commission_required)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      RETURNING id AS "executionId",position_id AS "positionId",price::text AS "executedPrice",executed_at AS "executedAt"`,
    [executionId, orderId, positionId, version, plan.contractVersion, plan.policyVersion, plan.entitlementVersion,
      request.quote, request.price, delta, remaining, plan.remainingMargin, plan.realizedPnl,plan.riskVersion ?? null,Boolean(plan.fx),Boolean(plan.fee)]);
    await this.dealing.record(client, { executionId, allocationNo: 1, positionId, version, accountId: request.account,
      instrumentId: request.instrument, quoteId: request.quote, contractVersion: plan.contractVersion,
      deltaLots: delta, positionLots: remaining });
    if (plan.fx) await postFx(client,executionId,plan.fx);
    if (plan.spreadPosting) await postEntitySpread(client,request.account,executionId,plan.spreadPosting);
    if (plan.fee) await postCharge(client,plan.fee,request.account,positionId,executionId,null);
    if (plan.postings) {
      for (const book of ["customer", "broker"] as const) {
        const { debit, credit } = plan.postings[book];
        await client.query(`INSERT INTO vexel.trade_journals (execution_id,book,currency,debit_code,credit_code,amount)
          VALUES ($1,$2,'USD',$3,$4,abs($5::numeric))`, [executionId, book, debit, credit, plan.realizedPnl]);
      }
    }
    const evidence = { orderId, executionId, positionId, quoteId: request.quote, policyVersion: plan.policyVersion,
      contractVersion: plan.contractVersion, entitlementVersion: plan.entitlementVersion, riskVersion: plan.riskVersion };
    await client.query("INSERT INTO vexel.execution_outbox (event_id,kind,payload) VALUES ($1,'trade.executed.v1',$2)",
      [executionId, evidence]);
    await audit(client, actor, "trade.executed", "execution", executionId, correlation, evidence);
    return execution;
  }
}
