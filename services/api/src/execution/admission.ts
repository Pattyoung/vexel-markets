import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { IsIn, IsOptional, IsString, IsUUID, Matches } from "class-validator";
import type { ApiContext } from "../context";
import { audit, Database, lockActor } from "../database";
import { atoms, decimalPattern } from "../market/pricing";
import { MarketStore } from "../market/store";

import { effectiveAuthority } from "./authority";
import { entitledQuote } from "./governed";
import { ExecutionWriter } from "./writer";

const keyPattern = /^[A-Za-z0-9_-]{16,100}$/;
const fields = `id AS "orderId", account_id AS "accountId", instrument_id AS "instrumentId", order_type AS "type",
  side,lots::text,requested_price::text AS "requestedPrice",requested_quote_id AS "requestedQuoteId",
  quote_id AS "quoteId",displayed_price::text AS "displayedPrice",pricing_policy_id AS "pricingPolicyId",
  contract_version_id AS "contractVersion",entitlement_version_id AS "entitlementVersion",
  execution_policy_version_id AS "executionPolicyVersion",risk_policy_version_id AS "riskPolicyVersion",status,reason,correlation_id AS "correlationId",decided_at AS "decidedAt"`;
const readFields = `${fields},
  (SELECT jsonb_build_object('id',r.id,'quoteId',r.quote_id,'price',r.price::text,'expiresAt',to_char(r.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    FROM vexel.requote_offers r WHERE r.order_id=order_decisions.id) AS requote,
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
  return { requote: null, executionId: null, positionId: null, executedPrice: null, executedAt: null, ...decision, mode: "demo" };
}

@Injectable()
export class OrderAdmission {
  constructor(private readonly db: Database, private readonly market: MarketStore, private readonly writer: ExecutionWriter) {}

  async submit({ actor, correlation }: ApiContext, accountId: string, key: string | undefined, input: OrderDto, acceptOffer?: string) {
    if (!key || !keyPattern.test(key)) throw new BadRequestException("A valid Idempotency-Key is required");
    const account = accountId.toLowerCase();
    const instrument = input.instrumentId.toLowerCase();
    const quote = input.quoteId.toLowerCase();
    const lots = positiveDecimal(input.lots);
    const requestedPrice = positiveDecimal(input.requestedPrice);
    const positionId = input.positionId?.toLowerCase();
    const fingerprint = createHash("sha256").update(JSON.stringify([instrument, quote, input.type, input.side, lots, requestedPrice, ...(positionId ? [positionId] : []), ...(acceptOffer ? ["requote",acceptOffer] : [])])).digest("hex");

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
      await client.query("SELECT pg_advisory_xact_lock(74032852)");
      const locked = await client.query<{ id: string }>(`SELECT i.id FROM vexel.instruments i
        WHERE i.id=$1 OR i.id IN (
          SELECT instrument_id FROM vexel.execution_positions WHERE account_id=$2 AND remaining_lots<>0
        ) ORDER BY i.id FOR SHARE OF i`,[instrument,account]);
      if (!locked.rows.some(row=>row.id===instrument)) {
        throw new NotFoundException("Instrument not found");
      }
      await client.query(`SELECT h.instrument_id FROM vexel.market_heads h
        WHERE h.instrument_id=$1 OR h.instrument_id IN (
          SELECT instrument_id FROM vexel.execution_positions WHERE account_id=$2 AND remaining_lots<>0
        ) ORDER BY h.instrument_id FOR UPDATE OF h`,[instrument,account]);
      const authority = await effectiveAuthority(client,instrument);
      const { rows: [offer] } = acceptOffer ? await client.query(`SELECT r.*,r.expires_at>clock_timestamp() AS valid,
        EXISTS (SELECT 1 FROM vexel.requote_resolutions x WHERE x.offer_id=r.id) AS resolved
        FROM vexel.requote_offers r JOIN vexel.order_decisions o ON o.id=r.order_id
        WHERE r.id=$1 AND o.actor_id=$2 AND o.account_id=$3 FOR UPDATE OF r`, [acceptOffer,actor.id,account]) : { rows: [] };
      if (acceptOffer && (!offer?.valid || offer.resolved || offer.policy_id !== authority?.execution.id
          || offer.entitlement_id !== authority?.entitlement.id || offer.risk_id !== authority?.risk.id)) {
        throw new ConflictException("Requote expired, resolved or superseded");
      }
      const { rows: [display] } = await client.query<{ id: string; bid: string; ask: string; policy_id: string }>(
        `SELECT q.id,q.bid::text,q.ask::text,q.policy_id FROM vexel.broker_quotes q
        JOIN vexel.reference_ticks r ON r.id=q.reference_id
        WHERE q.id=$1 AND q.instrument_id=$2 AND r.provider='sourced-replay'`, [quote, instrument]);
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
      const current = !acceptOffer && !restricted && display && input.type==="market" && authority?.execution.terms.requote === true
        && (result==="quote_unavailable" || result==="requested_price_unavailable")
        ? await this.market.lockUsableQuote(client,instrument) : undefined;
      const ttl = authority?.execution.terms.requoteMs;
      const canOffer = current && current.id !== quote && authority && Number.isSafeInteger(ttl)
        && Number(ttl)>0 && Number(ttl)<=2147483647 && await entitledQuote(client,instrument,current.id,authority);
      const { rows: [pinned] } = positionId && canOffer ? await client.query(`SELECT contract_version FROM vexel.execution_positions
        WHERE position_id=$1 AND account_id=$2 AND instrument_id=$3 AND remaining_lots<>0`, [positionId,account,instrument]) : {rows:[]};
      const specification = typeof prepared === "string" ? pinned?.contract_version ?? authority?.specification.id : prepared.plan.contractVersion;
      if (offer && typeof prepared !== "string" && offer.specification_id !== specification) {
        throw new ConflictException("Requote contract superseded");
      }
      const orderId = randomUUID();
      const { rows: [decision] } = await client.query<Decision>(`
        INSERT INTO vexel.order_decisions (id,actor_id,account_id,instrument_id,request_key,fingerprint,order_type,side,lots,
          requested_price,requested_quote_id,quote_id,displayed_price,pricing_policy_id,status,reason,correlation_id,
          contract_version_id,entitlement_version_id,execution_policy_version_id,risk_policy_version_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
        RETURNING ${fields}
      `, [orderId, actor.id, account, instrument, key, fingerprint, input.type, input.side, lots, requestedPrice,
        quote, display?.id ?? null, displayed, display?.policy_id ?? null, typeof prepared === "string" ? "rejected" : "filled", result, correlation,
        authority ? specification : null,authority?.entitlement.id,authority?.execution.id,authority?.risk.id]);
      if (typeof prepared !== "string") {
        const execution = await this.writer.commit(client, prepared, orderId, actor.id, correlation);
        if (offer) {
          const resolution = await client.query(`INSERT INTO vexel.requote_resolutions (offer_id,actor_id,outcome,accepted_order_id)
            SELECT id,$2,'accepted',$3 FROM vexel.requote_offers WHERE id=$1 AND expires_at>clock_timestamp()`,
          [offer.id,actor.id,orderId]);
          if (!resolution.rowCount) throw new ConflictException("Requote expired during acceptance");
          await audit(client,actor.id,"requote.accepted","requote",offer.id,correlation,{ orderId });
        }
        return receipt({ ...decision, ...execution });
      }
      const reason = result;
      await audit(client, actor.id, "order.rejected", "order", orderId, correlation,
        { reason, requestedQuoteId: quote, quoteId: display?.id, pricingPolicyId: display?.policy_id });
      if (offer) {
        await client.query("INSERT INTO vexel.requote_resolutions (offer_id,actor_id,outcome) VALUES ($1,$2,'unavailable')", [offer.id,actor.id]);
        await audit(client,actor.id,"requote.unavailable","requote",offer.id,correlation,{ orderId,reason });
      }
      if (canOffer && (!positionId || pinned)) {
        const { rows: [requote] } = await client.query(`WITH bounds AS (
          SELECT least($8::timestamptz,$9::timestamptz,clock_timestamp()+$10::integer*interval '1 millisecond') AS expires
        ) INSERT INTO vexel.requote_offers (id,order_id,quote_id,price,position_id,specification_id,entitlement_id,expires_at,policy_id,risk_id)
          SELECT $1,$2,$3,$4,$5,$6,$7,expires,$11,$12 FROM bounds WHERE expires>clock_timestamp()
          RETURNING id,quote_id AS "quoteId",price::text,expires_at AS "expiresAt"`,
        [randomUUID(),orderId,current.id,input.side==="buy" ? current.ask : current.bid,positionId ?? null,
          specification,authority.entitlement.id,current.validUntil,new Date(Math.min(...Object.values(authority).map(v=>v.effective_to.getTime()))),ttl,authority.execution.id,authority.risk.id]);
        if (requote) {
          await audit(client,actor.id,"requote.offered","requote",requote.id,correlation,{orderId});
          return receipt({ ...decision,requote: {...requote,expiresAt:requote.expiresAt.toISOString()} });
        }
      }
      return receipt(decision);
    });
  }

  async requotes({actor}: ApiContext,account: string) {
    const {rows} = await this.db.pool.query(`SELECT r.id,r.price::text,r.quote_id AS "quoteId",r.expires_at AS "expiresAt",
      o.instrument_id AS "instrumentId",o.side,o.lots::text,
      coalesce(x.outcome,CASE WHEN r.expires_at>clock_timestamp() THEN 'offered' ELSE 'expired' END) AS status
      FROM vexel.requote_offers r JOIN vexel.order_decisions o ON o.id=r.order_id
      LEFT JOIN vexel.requote_resolutions x ON x.offer_id=r.id WHERE o.actor_id=$1 AND o.account_id=$2
      ORDER BY r.offered_at DESC,r.id DESC LIMIT 100`, [actor.id,account]);
    return {mode:"demo",offers:rows};
  }

  async respond(ctx: ApiContext, account: string, offerId: string, key: string | undefined, accept: boolean) {
    if (accept) {
      const { rows: [offer] } = await this.db.pool.query(`SELECT r.position_id AS "positionId",r.quote_id AS "quoteId",
        r.price::text AS "requestedPrice",o.instrument_id AS "instrumentId",o.side,o.lots::text
        FROM vexel.requote_offers r JOIN vexel.order_decisions o ON o.id=r.order_id
        WHERE r.id=$1 AND o.account_id=$2 AND o.actor_id=$3`, [offerId,account,ctx.actor.id]);
      if (!offer) throw new NotFoundException("Requote not found");
      return this.submit(ctx,account,key,{...offer,type:"market"},offerId);
    }
    return this.db.transaction(async client => {
      await lockActor(client,ctx.actor);
      const { rows: [offer] } = await client.query(`SELECT r.id FROM vexel.requote_offers r
        JOIN vexel.order_decisions o ON o.id=r.order_id WHERE r.id=$1 AND o.account_id=$2 AND o.actor_id=$3 FOR UPDATE OF r`,
      [offerId,account,ctx.actor.id]);
      if (!offer) throw new NotFoundException("Requote not found");
      const updated = await client.query(`INSERT INTO vexel.requote_resolutions (offer_id,actor_id,outcome)
        VALUES ($1,$2,'rejected') ON CONFLICT DO NOTHING`, [offerId,ctx.actor.id]);
      if (!updated.rowCount) {
        const { rows: [resolved] } = await client.query("SELECT outcome FROM vexel.requote_resolutions WHERE offer_id=$1", [offerId]);
        if (resolved.outcome!=="rejected") throw new ConflictException("Requote already resolved");
      } else await audit(client,ctx.actor.id,"requote.rejected","requote",offerId,ctx.correlation);
      return { id: offerId,status:"rejected",mode:"demo" };
    });
  }

  async positions({actor}: ApiContext,account: string) {
    const {rows}=await this.db.pool.query(`SELECT p.position_id AS "positionId",p.instrument_id AS "instrumentId",
      i.symbol,p.contract_version AS "contractVersion",p.remaining_lots::text AS "signedLots",
      CASE WHEN p.remaining_lots>0 THEN 'buy' ELSE 'sell' END AS side,
      abs(p.remaining_lots)::text AS lots,p.remaining_margin::text AS "usedMargin",opening.price::text AS "entryPrice"
      FROM vexel.execution_positions p JOIN vexel.instruments i ON i.id=p.instrument_id
      JOIN vexel.execution_fills opening ON opening.position_id=p.position_id AND opening.position_version=1
      JOIN vexel.trading_accounts a ON a.id=p.account_id JOIN vexel.customers c ON c.id=a.customer_id
      WHERE p.account_id=$1 AND c.user_id=$2 AND p.remaining_lots<>0 ORDER BY p.position_id LIMIT 100`,[account,actor.id]);
    return {mode:"demo",positions:rows};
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
