import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { ApiContext } from "../context";
import { effectiveAuthority } from "../execution/authority";
import { entitledQuote } from "../execution/governed";
import { audit, Database, lockActor } from "../database";
import { atoms, price, sourceTime, unavailable, type FeedState, type Policy } from "./pricing";
import { krakenBookDataset, krakenProvider } from "./kraken";
import { replayProvider, type Delivery } from "./provider";

const validDate = (value: number) => Number.isFinite(new Date(value).getTime()) ? new Date(value) : null;

type Head = Policy & { instrument_id: string; policy_id: string; provider: string; provider_symbol: string; state: FeedState };
export type PolicyProposal = Policy & { providerSymbol: string; provider?:string };
const headFields = `h.instrument_id,h.policy_id,h.provider,h.provider_symbol,h.state,p.tick,p.spread_ticks AS "spreadTicks",p.max_spread_ticks AS "maxSpreadTicks",
  p.max_age_ms AS "maxAgeMs",p.future_skew_ms AS "futureSkewMs",p.max_move_bps AS "maxMoveBps",p.recovery_ticks AS "recoveryTicks"`;

@Injectable()
export class MarketStore {
  constructor(private readonly db: Database) {}

  async propose(context: ApiContext, instrument: string, input: PolicyProposal) {
    const provider=input.provider ?? replayProvider;
    if (![replayProvider,krakenProvider].includes(provider) || (provider===krakenProvider && !/^[A-Z0-9]{2,15}\/[A-Z0-9]{2,15}$/.test(input.providerSymbol))) throw new BadRequestException("Invalid provider mapping");
    if ((input.maxSpreadTicks!=null && input.maxSpreadTicks<input.spreadTicks) || !atoms(input.tick) || input.futureSkewMs >= input.maxAgeMs) throw new BadRequestException("Invalid tick or timestamp policy");
    return this.db.transaction(async client => {
      await lockActor(client, context.actor);
      if (!(await client.query("SELECT id FROM vexel.instruments WHERE id=$1", [instrument])).rowCount) throw new NotFoundException("Instrument not found");
      const id = randomUUID();
      await client.query(`INSERT INTO vexel.price_policies
        (id,instrument_id,provider,provider_symbol,tick,spread_ticks,max_age_ms,future_skew_ms,max_move_bps,recovery_ticks,proposed_by,max_spread_ticks)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, instrument, provider, input.providerSymbol, input.tick, input.spreadTicks, input.maxAgeMs, input.futureSkewMs,
        input.maxMoveBps, input.recoveryTicks, context.actor.id,input.maxSpreadTicks ?? null]);
      await audit(client, context.actor.id, "pricing.propose", "instrument", instrument, context.correlation, { policyId: id, ...input });
      return { id, mode: "demo", status: "proposed" };
    });
  }

  async approve(context: ApiContext, id: string, reason: string) {
    try {
      return await this.db.transaction(async client => {
        await lockActor(client, context.actor);
        const { rows: [policy] } = await client.query(
          "SELECT p.* FROM vexel.price_policies p JOIN vexel.instruments i ON i.id=p.instrument_id WHERE p.id=$1 FOR UPDATE OF i", [id]);
        if (!policy) throw new NotFoundException("Pricing policy not found");
        if (policy.proposed_by === context.actor.id) throw new ConflictException("A second staff identity must approve the policy");
        const approval = await client.query("INSERT INTO vexel.price_approvals (policy_id,approved_by) VALUES ($1,$2) ON CONFLICT DO NOTHING", [id, context.actor.id]);
        if (!approval.rowCount) throw new ConflictException("Policy already approved");
        const { rows: [old] } = await client.query("SELECT policy_id FROM vexel.market_heads WHERE instrument_id=$1 FOR UPDATE", [policy.instrument_id]);
        const initial = unavailable("policy_activated");
        await client.query(`INSERT INTO vexel.market_heads VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (instrument_id) DO UPDATE SET policy_id=EXCLUDED.policy_id,provider=EXCLUDED.provider,
          provider_symbol=EXCLUDED.provider_symbol,state=EXCLUDED.state`,
        [policy.instrument_id, id, policy.provider, policy.provider_symbol, initial]);
        await this.incident(client, policy.instrument_id, policy.provider, initial);
        await audit(client, context.actor.id, "pricing.approve", "instrument", policy.instrument_id, context.correlation,
          { previousPolicyId: old?.policy_id, policyId: id, reason });
        return { id, mode: "demo", status: "approved" };
      });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw new ConflictException("The provider symbol is already mapped");
      throw error;
    }
  }

  async ingest(delivery: Delivery) {
    await this.db.transaction(async client => {
      const live=delivery.provider!==replayProvider;
      if (live) {
        // Authority transitions acquire this instrument lock before changing the effective version.
        const mapped=await client.query(`SELECT i.id FROM vexel.instruments i JOIN vexel.market_heads h ON h.instrument_id=i.id
          WHERE h.provider=$1 AND h.provider_symbol=$2 AND i.listed FOR SHARE OF i`,[delivery.provider,delivery.symbol]);
        if (!mapped.rowCount) return;
      }
      const { rows: [head] } = await client.query<Head>(`SELECT ${headFields}
        FROM vexel.market_heads h JOIN vexel.price_policies p ON p.id=h.policy_id
        WHERE h.provider=$1 AND h.provider_symbol=$2 FOR UPDATE OF h`, [delivery.provider, delivery.symbol]);
      const permission=live && head && delivery.provider===krakenProvider && delivery.dataset===krakenBookDataset
        ? (await client.query("SELECT * FROM vexel.live_market_permissions WHERE policy_id=$1",[head.policy_id])).rows[0] : undefined;
      if (live && !permission) {
        if (head && head.state.reason!=="live_permission_unavailable") await this.setHead(client,head,unavailable("live_permission_unavailable"));
        return;
      }
      const { rows: [clock] } = await client.query<{ now: Date }>("SELECT clock_timestamp() AS now");
      const now = clock.now.getTime();
      if (delivery.tradeId) {
        const source=sourceTime(delivery.sourceAt);
        if (head && permission && source!==undefined && source<=delivery.receivedAt+head.futureSkewMs
            && source>now-head.maxAgeMs && delivery.receivedAt<=now) {
          await client.query(`INSERT INTO vexel.live_market_trades
            (provider,symbol,trade_id,entitlement_id,source_at,received_at,raw)
            VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,[delivery.provider,delivery.symbol,delivery.tradeId,
            permission.entitlement_id,new Date(source),new Date(delivery.receivedAt),delivery.raw]);
        }
        return;
      }
      const output = head ? price(head, head.state, delivery, now) : undefined;
      const reference = randomUUID();
      const original = sourceTime(delivery.sourceAt);
      const deliveryKey=createHash("sha256").update(JSON.stringify([delivery.provider,delivery.dataset,delivery.epoch,delivery.symbol,
        delivery.sourceAt,delivery.sourceSequence,delivery.receivedAt,delivery.replayAt,delivery.bid,delivery.ask])).digest("hex");
      const archived=await client.query(`INSERT INTO vexel.reference_ticks
        (id,provider,dataset,epoch,instrument_id,raw,source_at,received_at,replay_at,normalized,disposition,delivery_key,source_sequence)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(delivery_key) DO NOTHING`, [
        reference, delivery.provider, delivery.dataset, delivery.epoch, head?.instrument_id ?? null, JSON.stringify(delivery.raw ?? null),
        original === undefined ? null : new Date(original), validDate(delivery.receivedAt) ?? clock.now, live ? null : validDate(delivery.replayAt),
        output?.normalized ?? null, output?.reason ?? "unmapped_symbol",deliveryKey,delivery.sourceSequence ?? null,
      ]);
      if (!archived.rowCount || !head || !output) return;
      if (output.quote && (!permission || (permission.derived_pricing && permission.effective_to.getTime()>now))) {
        const quote = randomUUID();
        const validUntil = Math.min(output.quote.validUntil,permission?.effective_to.getTime() ?? Infinity);
        await client.query(`INSERT INTO vexel.broker_quotes VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [quote, head.instrument_id, head.policy_id, reference, output.quote.bid, output.quote.ask, clock.now, new Date(validUntil)]);
        if (permission) await client.query("INSERT INTO vexel.live_quote_authority VALUES ($1,$2)",[quote,permission.entitlement_id]);
        await client.query("SELECT vexel.append_execution_event('market',$1,'quote',$2)",[head.instrument_id,quote]);
        output.state.quoteId = quote;
        output.state.validUntil = validUntil;
      }
      await this.setHead(client, head, output.state, reference);
    });
  }

  async guard(provider: string, reason?: string) {
    await this.db.transaction(async client => {
      const { rows } = await client.query<Head>(`SELECT ${headFields}
        FROM vexel.market_heads h JOIN vexel.price_policies p ON p.id=h.policy_id
        WHERE h.provider=$1 AND ($2::text IS NOT NULL OR (
          h.state->>'status' <> 'unavailable' AND (h.state->>'validUntil')::bigint <= extract(epoch FROM clock_timestamp()) * 1000
        )) ORDER BY h.instrument_id FOR UPDATE OF h`, [provider, reason ?? null]);
      for (const head of rows) {
        const state = unavailable(reason ?? "stale_feed", head.state);
        if (head.state.status !== state.status || head.state.reason !== state.reason) await this.setHead(client, head, state);
      }
    });
  }

  private async setHead(client: PoolClient, head: Head, state: FeedState, ref?: string) {
    await client.query("UPDATE vexel.market_heads SET state=$2 WHERE instrument_id=$1", [head.instrument_id, state]);
    if (head.state.status !== state.status || head.state.reason !== state.reason) {
      const incident=await this.incident(client, head.instrument_id, head.provider, state, ref);
      if (incident) {
        await client.query("SELECT vexel.append_execution_event('market',$1,'market_state',$2)",[head.instrument_id,incident]);
      }
    }
  }

  private async incident(client: PoolClient, instrument: string, provider: string, state: FeedState, ref?: string) {
    const event=state.status==="unavailable" ? randomUUID() : null;
    await client.query("INSERT INTO vexel.market_incidents (instrument_id,provider,state,reason,reference_id,event_id) VALUES ($1,$2,$3,$4,$5,$6)",
      [instrument, provider, state.status, state.reason, ref ?? null,event]);
    return event;
  }

  async liveSymbols() {
    const {rows}=await this.db.pool.query<{provider_symbol:string}>(`SELECT DISTINCT p.provider_symbol
      FROM vexel.live_market_permissions p JOIN vexel.market_heads h ON h.policy_id=p.policy_id
      JOIN vexel.instruments i ON i.id=h.instrument_id WHERE i.listed ORDER BY p.provider_symbol LIMIT 50`);
    return rows.map(row=>row.provider_symbol);
  }

  async snapshot() {
    const { rows } = await this.db.pool.query(`SELECT i.id AS "instrumentId",i.symbol,coalesce(h.provider,'none') AS source,
      CASE WHEN NOT i.listed OR entitlement.terms->>'liveStatus'='SUSPENDED' THEN 'SUSPENDED'
        WHEN entitlement.terms->>'liveStatus' IN ('DELAYED','HISTORICAL') THEN entitlement.terms->>'liveStatus'
        WHEN h.provider='sourced-replay' AND q.id IS NOT NULL THEN 'HISTORICAL'
        WHEN h.provider='kraken-spot' AND lp.policy_id IS NULL THEN 'LIVE_PERMISSION_PENDING'
        WHEN lp.status='LIVE_INTERNAL_ONLY' AND h.state->>'status'='available'
          AND (h.state->>'validUntil')::bigint>extract(epoch FROM clock_timestamp())*1000 THEN lp.status
        WHEN h.provider='kraken-spot' AND qa.quote_id IS NULL THEN 'UNAVAILABLE'
        WHEN q.id IS NULL THEN 'UNAVAILABLE' ELSE lp.status END AS "pricingStatus",
      CASE WHEN h.provider='kraken-spot' AND lp.policy_id IS NULL THEN 'unavailable'
        WHEN (h.state->>'status') IN ('available','recovering') AND coalesce((h.state->>'validUntil')::bigint,0) <= extract(epoch FROM clock_timestamp()) * 1000
        THEN 'unavailable' ELSE coalesce(h.state->>'status','unavailable') END AS status,
      CASE WHEN i.listed AND q.id IS NOT NULL AND coalesce(entitlement.terms->>'liveStatus','') NOT IN ('DELAYED','SUSPENDED')
        AND (h.provider='sourced-replay' OR (lp.status='LIVE_AUTHORIZED' AND lp.customer_display AND qa.quote_id IS NOT NULL))
        THEN jsonb_build_object('id',q.id,'bid',q.bid::text,'ask',q.ask::text,'validUntil',q.valid_until,
          'policyId',q.policy_id,'sourceAt',r.source_at,'entitlementId',qa.entitlement_id,
          'priceOrigin',CASE WHEN h.provider='sourced-replay' THEN 'historical_replay' ELSE 'live' END) END AS quote
      FROM vexel.instruments i LEFT JOIN vexel.market_heads h ON h.instrument_id=i.id
      LEFT JOIN vexel.broker_quotes q ON q.id=(h.state->>'quoteId')::uuid AND h.state->>'status'='available' AND q.valid_until>clock_timestamp()
      LEFT JOIN vexel.live_market_permissions lp ON lp.policy_id=h.policy_id
      LEFT JOIN vexel.live_quote_authority qa ON qa.quote_id=q.id AND qa.entitlement_id=lp.entitlement_id
      LEFT JOIN vexel.reference_ticks r ON r.id=q.reference_id
      LEFT JOIN vexel.effective_trading_versions entitlement ON entitlement.instrument_id=i.id AND entitlement.kind='entitlement'
      WHERE i.listed OR h.provider='kraken-spot' ORDER BY i.symbol`);
    return this.db.transaction(async client => {
      for (const row of rows) {
        if (!row.quote) continue;
        const authority = await effectiveAuthority(client,row.instrumentId);
        row.quote.executionEligible = Boolean(row.source===replayProvider && authority && await entitledQuote(client,row.instrumentId,row.quote.id,authority));
        if (Date.parse(row.quote.validUntil)<=Date.now()) {
          row.quote=null;
          row.status="unavailable";
          row.pricingStatus="UNAVAILABLE";
        }
      }
      return rows;
    });
  }

  async history(instrument: string) {
    const { rows } = await this.db.pool.query(`SELECT id,bid::text,ask::text,policy_id AS "policyId",
      published_at AS "publishedAt",valid_until AS "validUntil",false AS "executionEligible" FROM vexel.broker_quotes
      WHERE instrument_id=$1 ORDER BY published_at DESC,id DESC LIMIT 100`, [instrument]);
    return rows;
  }

  async admin() {
    const { rows } = await this.db.pool.query(`SELECT i.symbol,h.instrument_id,h.policy_id,h.provider,h.provider_symbol,h.state,
      CASE WHEN h.state->>'status' <> 'unavailable' AND (h.state->>'validUntil')::bigint <= extract(epoch FROM clock_timestamp()) * 1000
        THEN 'stale_feed' ELSE h.state->>'reason' END AS "currentReason"
      FROM vexel.market_heads h JOIN vexel.instruments i ON i.id=h.instrument_id ORDER BY i.symbol`);
    const incidents = await this.db.pool.query("SELECT * FROM vexel.market_incidents ORDER BY id DESC LIMIT 100");
    return { mode: "demo", heads: rows, incidents: incidents.rows };
  }

  async evidence(id: string) {
    const { rows: [evidence] } = await this.db.pool.query(`SELECT q.id,q.bid::text,q.ask::text,q.policy_id AS "policyId",
      q.published_at AS "publishedAt",q.valid_until AS "validUntil",to_jsonb(r) AS reference
      FROM vexel.broker_quotes q JOIN vexel.reference_ticks r ON r.id=q.reference_id WHERE q.id=$1`, [id]);
    if (!evidence) throw new NotFoundException("Quote not found");
    return { mode: "demo", ...evidence };
  }

  // The future execution transaction must lock the same head and retain that lock until commit.
  async lockUsableQuote(client: PoolClient, instrument: string, quote?: string) {
    const listed = await client.query("SELECT id FROM vexel.instruments WHERE id=$1 AND listed FOR SHARE", [instrument]);
    if (!listed.rowCount) return undefined;
    const head = await client.query(`SELECT h.instrument_id FROM vexel.market_heads h
      WHERE h.instrument_id=$1 FOR UPDATE`, [instrument]);
    if (!head.rowCount) return undefined;
    return (await client.query(`SELECT q.id,q.bid::text,q.ask::text,q.policy_id AS "policyId",q.valid_until AS "validUntil"
      FROM vexel.market_heads h JOIN vexel.instruments i ON i.id=h.instrument_id
      JOIN vexel.broker_quotes q ON q.instrument_id=h.instrument_id AND q.policy_id=h.policy_id
      WHERE h.instrument_id=$1 AND ($2::uuid IS NULL OR q.id=$2) AND q.id=(h.state->>'quoteId')::uuid
        AND i.listed AND h.provider='sourced-replay' AND h.state->>'status'='available' AND q.valid_until>clock_timestamp()`, [instrument, quote ?? null])).rows[0];
  }
}
