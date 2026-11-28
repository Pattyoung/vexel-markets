import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { IsIn, IsOptional, IsString, IsUUID, Matches } from "class-validator";
import type { ApiContext } from "../context";
import { audit, Database, lockActor } from "../database";
import { atoms, decimalPattern } from "../market/pricing";
import { MarketStore } from "../market/store";

import { ExecutionWriter } from "./writer";

const keyPattern = /^[A-Za-z0-9_-]{16,100}$/;
const fields = `id AS "orderId", account_id AS "accountId", instrument_id AS "instrumentId", order_type AS "type",
  side,lots::text,requested_price::text AS "requestedPrice",requested_quote_id AS "requestedQuoteId",
  quote_id AS "quoteId",displayed_price::text AS "displayedPrice",pricing_policy_id AS "pricingPolicyId",
  status,reason,correlation_id AS "correlationId",decided_at AS "decidedAt"`;
const readFields = `${fields},
  (SELECT id FROM vexel.execution_fills WHERE order_id=order_decisions.id) AS "executionId",
  (SELECT position_id FROM vexel.execution_fills WHERE order_id=order_decisions.id) AS "positionId",
  (SELECT price::text FROM vexel.execution_fills WHERE order_id=order_decisions.id) AS "executedPrice",
  (SELECT executed_at FROM vexel.execution_fills WHERE order_id=order_decisions.id) AS "executedAt"`;
type Decision = Record<string, unknown>;

export class OrderDto {
  @IsUUID("4") instrumentId!: string;
  @IsOptional() @IsUUID("4") positionId?: string;
  @IsUUID("4") quoteId!: string;
  @IsIn(["market", "pending"]) type!: "market" | "pending";
  @IsIn(["buy", "sell"]) side!: "buy" | "sell";
  @IsString() @Matches(decimalPattern) lots!: string;
  @IsString() @Matches(decimalPattern) requestedPrice!: string;
}

export function positiveDecimal(value: string) {
  if (atoms(value) === undefined) throw new BadRequestException("Lots and requested price must be positive decimal strings");
  const [whole, fraction] = value.split(".");
  const rest = fraction?.replace(/0+$/, "");
  return rest ? `${whole}.${rest}` : whole;
}

function receipt(decision: Decision) {
  return { executionId: null, positionId: null, executedPrice: null, executedAt: null, ...decision, mode: "demo" };
}

@Injectable()
export class OrderAdmission {
  constructor(private readonly db: Database, private readonly market: MarketStore, private readonly writer: ExecutionWriter) {}

  async submit({ actor, correlation }: ApiContext, accountId: string, key: string | undefined, input: OrderDto) {
    if (!key || !keyPattern.test(key)) throw new BadRequestException("A valid Idempotency-Key is required");
    const account = accountId.toLowerCase();
    const instrument = input.instrumentId.toLowerCase();
    const quote = input.quoteId.toLowerCase();
    const lots = positiveDecimal(input.lots);
    const requestedPrice = positiveDecimal(input.requestedPrice);
    const positionId = input.positionId?.toLowerCase();
    const fingerprint = createHash("sha256").update(JSON.stringify([instrument, quote, input.type, input.side, lots, requestedPrice, ...(positionId ? [positionId] : [])])).digest("hex");

    return this.db.transaction(async client => {
      await lockActor(client, actor);
      const { rows: [customer] } = await client.query<{ id: string; status: string }>(
        "SELECT id,status FROM vexel.customers WHERE user_id=$1 FOR SHARE", [actor.id]);
      if (!customer) throw new NotFoundException("Account not found");
      const { rows: [owned] } = await client.query<{ status: string }>(
        "SELECT status FROM vexel.trading_accounts WHERE id=$1 AND customer_id=$2 FOR UPDATE", [account, customer.id]);
      if (!owned) throw new NotFoundException("Account not found");

      const { rows: [existing] } = await client.query<Decision & { fingerprint: string }>(
        `SELECT ${readFields},fingerprint FROM vexel.order_decisions WHERE actor_id=$1 AND account_id=$2 AND request_key=$3`, [actor.id, account, key]);
      if (existing) {
        const { fingerprint: previous, ...decision } = existing;
        if (previous !== fingerprint) throw new ConflictException("Idempotency key already used for another order");
        return receipt(decision);
      }
      if (!(await client.query("SELECT id FROM vexel.instruments WHERE id=$1", [instrument])).rowCount) {
        throw new NotFoundException("Instrument not found");
      }
      const { rows: [display] } = await client.query<{ id: string; bid: string; ask: string; policy_id: string }>(
        "SELECT id,bid::text,ask::text,policy_id FROM vexel.broker_quotes WHERE id=$1 AND instrument_id=$2", [quote, instrument]);
      const restricted = customer.status !== "eligible" || owned.status !== "active";
      const usable = !restricted && await this.market.lockUsableQuote(client, instrument, quote);
      const displayed = display ? (input.side === "buy" ? display.ask : display.bid) : null;
      let result = restricted ? "account_restricted" : "quote_unavailable";
      let prepared: Awaited<ReturnType<ExecutionWriter["prepare"]>> = result;
      if (usable && displayed) {
        prepared = input.type !== "market" ? "execution_policy_unavailable"
          : await this.writer.prepare(client, { account, instrument, quote, price: requestedPrice, side: input.side, lots, positionId }, displayed);
        if (typeof prepared !== "string" && !(await this.market.lockUsableQuote(client, instrument, quote))) prepared = "quote_unavailable";
        result = typeof prepared === "string" ? prepared : "committed_execution";
      }
      const orderId = randomUUID();
      const { rows: [decision] } = await client.query<Decision>(`
        INSERT INTO vexel.order_decisions (id,actor_id,account_id,instrument_id,request_key,fingerprint,order_type,side,lots,
          requested_price,requested_quote_id,quote_id,displayed_price,pricing_policy_id,status,reason,correlation_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
        RETURNING ${fields}
      `, [orderId, actor.id, account, instrument, key, fingerprint, input.type, input.side, lots, requestedPrice,
        quote, display?.id ?? null, displayed, display?.policy_id ?? null, typeof prepared === "string" ? "rejected" : "filled", result, correlation]);
      if (typeof prepared !== "string") {
        const execution = await this.writer.commit(client, prepared, orderId, actor.id, correlation);
        return receipt({ ...decision, ...execution });
      }
      const reason = result;
      await audit(client, actor.id, "order.rejected", "order", orderId, correlation,
        { reason, requestedQuoteId: quote, quoteId: display?.id, pricingPolicyId: display?.policy_id });
      return receipt(decision);
    });
  }

  async recent() {
    const { rows } = await this.db.pool.query<Decision>(
      `SELECT ${readFields} FROM vexel.order_decisions ORDER BY decided_at DESC,id DESC LIMIT 100`);
    return { mode: "demo", orders: rows.map(receipt) };
  }

  async lookup({ actor }: ApiContext, account: string, key: string) {
    if (!keyPattern.test(key)) throw new BadRequestException("Invalid request key");
    const { rows: [decision] } = await this.db.pool.query<Decision>(
      `SELECT ${readFields} FROM vexel.order_decisions WHERE actor_id=$1 AND account_id=$2 AND request_key=$3`, [actor.id, account, key]);
    if (!decision) throw new NotFoundException("Order decision not found");
    return receipt(decision);
  }

  async history({ actor }: ApiContext, account: string, before?: string) {
    const owned = await this.db.pool.query(`SELECT a.id FROM vexel.trading_accounts a JOIN vexel.customers c ON c.id=a.customer_id
      WHERE a.id=$1 AND c.user_id=$2`, [account, actor.id]);
    if (!owned.rowCount) throw new NotFoundException("Account not found");
    const { rows } = await this.db.pool.query<Decision>(`
      SELECT ${readFields} FROM vexel.order_decisions WHERE account_id=$1 AND actor_id=$2 AND
        ($3::uuid IS NULL OR (decided_at,id) < (SELECT decided_at,id FROM vexel.order_decisions WHERE id=$3 AND account_id=$1 AND actor_id=$2))
      ORDER BY decided_at DESC,id DESC LIMIT 101
    `, [account, actor.id, before ?? null]);
    const page = rows.slice(0, 100);
    return { mode: "demo", decisions: page.map(receipt), nextCursor: rows.length > 100 ? page.at(-1)?.orderId : null };
  }
}
