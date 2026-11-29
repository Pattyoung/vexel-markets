import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { ApiContext } from "../context";
import { effectiveAuthority } from "../execution/authority";
import { entitledQuote } from "../execution/governed";
import { audit, Database, lockActor } from "../database";
import { atoms, price, sourceTime, unavailable, type FeedState, type Policy } from "./pricing";
import { replayProvider, type Delivery } from "./provider";

const validDate = (value: number) => Number.isFinite(new Date(value).getTime()) ? new Date(value) : null;

type Head = Policy & { instrument_id: string; policy_id: string; provider: string; provider_symbol: string; state: FeedState };
export type PolicyProposal = Policy & { providerSymbol: string };
const headFields = `h.instrument_id,h.policy_id,h.provider,h.provider_symbol,h.state,p.tick,p.spread_ticks AS "spreadTicks",p.max_spread_ticks AS "maxSpreadTicks",
  p.max_age_ms AS "maxAgeMs",p.future_skew_ms AS "futureSkewMs",p.max_move_bps AS "maxMoveBps",p.recovery_ticks AS "recoveryTicks"`;

@Injectable()
export class MarketStore {
  constructor(private readonly db: Database) {}

  async propose(context: ApiContext, instrument: string, input: PolicyProposal) {
    if ((input.maxSpreadTicks!=null && input.maxSpreadTicks<input.spreadTicks) || !atoms(input.tick) || input.futureSkewMs >= input.maxAgeMs) throw new BadRequestException("Invalid tick or timestamp policy");
    return this.db.transaction(async client => {
      await lockActor(client, context.actor);
      if (!(await client.query("SELECT id FROM vexel.instruments WHERE id=$1", [instrument])).rowCount) throw new NotFoundException("Instrument not found");
      const id = randomUUID();
      await client.query(`INSERT INTO vexel.price_policies
        (id,instrument_id,provider,provider_symbol,tick,spread_ticks,max_age_ms,future_skew_ms,max_move_bps,recovery_ticks,proposed_by,max_spread_ticks)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, instrument, replayProvider, input.providerSymbol, input.tick, input.spreadTicks, input.maxAgeMs, input.futureSkewMs,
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
      const { rows: [head] } = await client.query<Head>(`SELECT ${headFields}
        FROM vexel.market_heads h JOIN vexel.price_policies p ON p.id=h.policy_id
        WHERE h.provider=$1 AND h.provider_symbol=$2 FOR UPDATE OF h`, [delivery.provider, delivery.symbol]);
      const { rows: [clock] } = await client.query<{ now: Date }>("SELECT clock_timestamp() AS now");
      const now = clock.now.getTime();
      const output = head ? price(head, head.state, delivery, now) : undefined;
      const reference = randomUUID();
      const original = sourceTime(delivery.sourceAt);
      await client.query(`INSERT INTO vexel.reference_ticks
        (id,provider,dataset,epoch,instrument_id,raw,source_at,received_at,replay_at,normalized,disposition)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [
        reference, delivery.provider, delivery.dataset, delivery.epoch, head?.instrument_id ?? null, JSON.stringify(delivery.raw ?? null),
        original === undefined ? null : new Date(original), validDate(delivery.receivedAt) ?? clock.now, validDate(delivery.replayAt),
        output?.normalized ?? null, output?.reason ?? "unmapped_symbol",
      ]);
      if (!head || !output) return;
      if (output.quote) {
        const quote = randomUUID();
        await client.query(`INSERT INTO vexel.broker_quotes VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [quote, head.instrument_id, head.policy_id, reference, output.quote.bid, output.quote.ask, clock.now, new Date(output.quote.validUntil)]);
        output.state.quoteId = quote;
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
    if (head.state.status !== state.status || head.state.reason !== state.reason) await this.incident(client, head.instrument_id, head.provider, state, ref);
  }

  private async incident(client: PoolClient, instrument: string, provider: string, state: FeedState, ref?: string) {
    await client.query("INSERT INTO vexel.market_incidents (instrument_id,provider,state,reason,reference_id) VALUES ($1,$2,$3,$4,$5)",
      [instrument, provider, state.status, state.reason, ref ?? null]);
  }

  async snapshot() {
    const { rows } = await this.db.pool.query(`SELECT i.id AS "instrumentId",i.symbol,
      CASE WHEN (h.state->>'status') IN ('available','recovering') AND coalesce((h.state->>'validUntil')::bigint,0) <= extract(epoch FROM clock_timestamp()) * 1000
        THEN 'unavailable' ELSE coalesce(h.state->>'status','unavailable') END AS status,
      CASE WHEN q.id IS NOT NULL THEN jsonb_build_object('id',q.id,'bid',q.bid::text,'ask',q.ask::text,'validUntil',q.valid_until,'policyId',q.policy_id) END AS quote
      FROM vexel.instruments i LEFT JOIN vexel.market_heads h ON h.instrument_id=i.id
      LEFT JOIN vexel.broker_quotes q ON q.id=(h.state->>'quoteId')::uuid AND h.state->>'status'='available' AND q.valid_until>clock_timestamp()
      WHERE i.listed ORDER BY i.symbol`);
    return this.db.transaction(async client => {
      for (const row of rows) {
        if (!row.quote) continue;
        const authority = await effectiveAuthority(client,row.instrumentId);
        row.quote.executionEligible = Boolean(authority && await entitledQuote(client,row.instrumentId,row.quote.id,authority));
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
        AND i.listed AND h.state->>'status'='available' AND q.valid_until>clock_timestamp()`, [instrument, quote ?? null])).rows[0];
  }
}
