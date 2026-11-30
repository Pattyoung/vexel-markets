import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { FeedSink } from "../market/connection";
import { atoms,price,sourceTime,unavailable, type Policy } from "../market/pricing";
import type { Delivery } from "../market/provider";

export class ReferenceMarket implements FeedSink {
  constructor(private readonly pool:Pool) {}
  async history(instrument:string,frame:string){
    const durations:Record<string,string>={"1m":"1 minute","5m":"5 minutes","15m":"15 minutes","1h":"1 hour"};
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(instrument) || !Object.hasOwn(durations,frame))
      return {classification:"unavailable",bars:[],unobservedIntervals:0};
    const {rows:[report]}=await this.pool.query(`WITH grant_scope AS (
      SELECT h.id,p.provider FROM vexel_live.reference_history_grants h
      JOIN vexel_live.active_reference_permissions p ON p.id=h.permission_id
      LEFT JOIN vexel_live.reference_control_heads c ON c.permission_id=p.id
      WHERE p.instrument_id=$1 AND h.customer_display AND h.effective_window @> statement_timestamp()
        AND coalesce(c.action,'')<>'suspended'
        AND NOT EXISTS(SELECT 1 FROM vexel_live.reference_history_withdrawals w WHERE w.grant_id=h.id)
      ORDER BY h.recorded_at DESC,h.id LIMIT 1
    ), samples AS (
      SELECT date_bin($2::interval,o.source_at,'2000-01-01'::timestamptz) AS bucket,o.bid,o.source_at,o.id
      FROM grant_scope g JOIN vexel_live.reference_history_samples s ON s.history_grant_id=g.id
      JOIN vexel_live.provider_observations o ON o.id=s.observation_id
      WHERE o.source_at>=statement_timestamp()-240*$2::interval
    ), candles AS (
      SELECT bucket,extract(epoch FROM bucket)::bigint::text AS time,
        (array_agg(bid ORDER BY source_at,id))[1]::text AS open,max(bid)::text AS high,min(bid)::text AS low,
        (array_agg(bid ORDER BY source_at DESC,id DESC))[1]::text AS close FROM samples GROUP BY bucket
    )
    SELECT CASE WHEN count(*)=0 THEN 'unavailable' ELSE 'historical_reference' END AS classification,
      (SELECT provider FROM grant_scope) AS provider,(SELECT id FROM grant_scope) AS "historyGrantId",
      greatest(0,(extract(epoch FROM max(bucket)-min(bucket))/extract(epoch FROM $2::interval))::int+1-count(*))::int AS "unobservedIntervals",
      coalesce(jsonb_agg(to_jsonb(c)-'bucket'::text ORDER BY bucket),'[]') AS bars FROM candles c`,[instrument,durations[frame]]);
    return report;
  }
  async mappings(provider:string,feed:string) {
    return (await this.pool.query<{symbol:string}>(`SELECT DISTINCT symbol FROM vexel_live.active_reference_permissions
      WHERE provider=$1 AND feed=$2 ORDER BY symbol LIMIT 51`,[provider,feed])).rows.map(row=>row.symbol);
  }

  async ingest(delivery:Delivery) {
    const source=sourceTime(delivery.sourceAt);
    if (source===undefined || !Number.isSafeInteger(delivery.receivedAt) || !/^[a-f\d-]{36}$/i.test(delivery.epoch)) return;
    const bid=atoms(delivery.bid), ask=atoms(delivery.ask);
    if (!delivery.tradeId && (!bid || !ask || ask<bid)) return;
    const client=await this.pool.connect();
    let discard=false;
    try {
      await client.query("BEGIN");
      const {rows:mappings}=await client.query(`SELECT p.*,upper(p.effective_window) AS ends_at,clock_timestamp() AS now FROM vexel_live.active_reference_permissions p
        WHERE p.provider=$1 AND p.feed=$2 AND p.symbol=$3 ORDER BY p.id`,[delivery.provider,delivery.dataset,delivery.symbol]);
      for (const mapping of mappings) {
        await client.query("SELECT id FROM vexel_live.reference_permissions WHERE id=$1 FOR UPDATE",[mapping.id]);
        if (!(await client.query("SELECT 1 FROM vexel_live.active_reference_permissions WHERE id=$1",[mapping.id])).rowCount) continue;
        const {rows:[spec]}=await client.query(`SELECT id,terms,NOT terms ? 'marketWindows'
          OR vexel_live.instrument_session(terms,statement_timestamp()) AS session_open FROM vexel_live.effective_trading_versions
          WHERE instrument_id=$1 AND kind='specification' AND terms->>'provider'=$2 AND terms->>'feed'=$3`,
        [mapping.instrument_id,delivery.provider,delivery.dataset]);
        const {rows:[head]}=await client.query("SELECT * FROM vexel_live.reference_heads WHERE permission_id=$1",[mapping.id]);
        const now=mapping.now.getTime();
        const p=spec?.terms.pricing as Policy|undefined;
        if (source>delivery.receivedAt || delivery.receivedAt>now) continue;
        const key=createHash("sha256").update(JSON.stringify([mapping.id,
          delivery.tradeId ? ["trade",delivery.tradeId] : [delivery.epoch,delivery.sourceSequence,delivery.sourceAt]])).digest("hex");
        const decision=!delivery.tradeId && spec?.session_open && p && typeof p.tick==="string" &&
          [p.spreadTicks,p.maxSpreadTicks,p.maxAgeMs,p.futureSkewMs,p.maxMoveBps,p.recoveryTicks].every(
            value=>Number.isSafeInteger(value) && Number(value)>=0) && p.spreadTicks>0 && p.maxSpreadTicks!>=p.spreadTicks &&
          p.maxAgeMs>0 && p.maxMoveBps>0 && p.recoveryTicks>=2
          ? price(p,head?.policy_id===spec.id ? head.state : unavailable("new_policy"),{...delivery,replayAt:source},now,mapping.derived_pricing) : undefined;
        const {rows:[event]}=await client.query(`INSERT INTO vexel_live.provider_observations
          (permission_id,delivery_key,epoch,source_sequence,source_at,received_at,trade_id,bid,ask,raw)
          SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10 WHERE EXISTS(SELECT 1 FROM vexel_live.active_reference_permissions WHERE id=$1)
          ON CONFLICT(delivery_key) DO NOTHING RETURNING id`,
        [mapping.id,key,delivery.epoch,delivery.sourceSequence ?? null,new Date(source),new Date(delivery.receivedAt),
          delivery.tradeId ?? null,delivery.tradeId ? null : delivery.bid,delivery.tradeId ? null : delivery.ask,JSON.stringify(delivery.raw ?? null)]);
        if (!event) continue;
        const kind=delivery.tradeId ? "trade" : decision?.reason ?? (spec?.session_open===false ? "market_closed" : "pricing_policy_unavailable");
        const quote=decision?.quote;
        const expires=decision?.state.validUntil ? new Date(Math.min(decision.state.validUntil,mapping.ends_at.getTime())) : null;
        await client.query(`INSERT INTO vexel_live.provider_events(permission_id,observation_id,kind,policy_id,indicative_bid,indicative_ask,valid_until)
          VALUES($1,$2,$3,$4,$5,$6,$7)`,[mapping.id,event.id,kind,spec?.id ?? null,quote?.bid ?? null,quote?.ask ?? null,expires]);
        if (delivery.tradeId) continue;
        await client.query(`INSERT INTO vexel_live.reference_heads VALUES($1,$2,$3,$4,$5,$6,$7)
          ON CONFLICT(permission_id) DO UPDATE SET observation_id=$2,policy_id=$3,state=$4,indicative_bid=$5,indicative_ask=$6,valid_until=$7`,
        [mapping.id,event.id,spec?.id ?? null,decision?.state ?? unavailable(kind),quote?.bid ?? null,quote?.ask ?? null,
          expires]);
      }
      await client.query("COMMIT");
    } catch(error) {
      try { await client.query("ROLLBACK"); } catch { discard=true; }
      throw error;
    } finally { client.release(discard); }
  }

  async guard(provider:string,reason?:string) {
    await this.pool.query(`WITH changed AS (
      UPDATE vexel_live.reference_heads h SET state=h.state||jsonb_build_object('status','unavailable','reason',coalesce($2::text,'stale_feed'),'count',0,'validUntil',NULL),
        indicative_bid=NULL,indicative_ask=NULL,valid_until=NULL FROM vexel_live.reference_permissions p
      WHERE p.id=h.permission_id AND p.provider=$1 AND h.state->>'status'<>'unavailable'
      AND ($2::text IS NOT NULL OR coalesce(h.valid_until,to_timestamp((h.state->>'validUntil')::double precision/1000))<=clock_timestamp())
      RETURNING h.permission_id)
      INSERT INTO vexel_live.provider_events(permission_id,kind) SELECT permission_id,coalesce($2::text,'stale_feed') FROM changed`,[provider,reason ?? null]);
  }

  async catalog() {
    return (await this.pool.query(`SELECT i.id,i.symbol,i.asset_class,i.category,i.display_name,i.underlying,s.id AS specification_id,
      s.terms->>'minLots' AS min_lots,s.terms->>'maxLots' AS max_lots,s.terms->>'lotStep' AS lot_step,
      CASE WHEN coalesce(control.action,'')<>'suspended' AND p.customer_display AND h.state->>'status'='available' AND h.valid_until>clock_timestamp()
        AND h.policy_id=s.id THEN 'reference_available' ELSE 'unavailable' END AS reference_status,
      CASE WHEN coalesce(control.action,'')<>'suspended' AND p.customer_display AND h.state->>'status'='available' AND h.valid_until>clock_timestamp()
        AND h.policy_id=s.id THEN jsonb_build_object('bid',o.bid::text,'ask',o.ask::text,'sourceAt',o.source_at,
        'provider',p.provider,'symbol',p.symbol,'origin','live_reference','validUntil',least(h.valid_until,upper(p.effective_window))) END AS reference,
      CASE WHEN coalesce(control.action,'')<>'suspended' AND p.derived_display AND h.indicative_bid IS NOT NULL AND h.state->>'status'='available' AND h.valid_until>clock_timestamp()
        AND h.policy_id=s.id THEN jsonb_build_object('bid',h.indicative_bid::text,'ask',h.indicative_ask::text,'policyId',h.policy_id) END AS indicative,
      false AS executable,CASE WHEN s.id IS NULL THEN 'specification_required'
        WHEN s.terms ? 'marketWindows' AND NOT vexel_live.instrument_session(s.terms,statement_timestamp()) THEN 'market_closed'
        ELSE 'unavailable' END AS trading_status
      FROM vexel_live.catalogue_instruments i
      LEFT JOIN vexel_live.effective_trading_versions s ON s.instrument_id=i.id AND s.kind='specification'
      LEFT JOIN LATERAL(SELECT * FROM vexel_live.active_reference_permissions p
        WHERE p.instrument_id=i.id AND p.provider=s.terms->>'provider' AND p.feed=s.terms->>'feed'
        ORDER BY lower(p.effective_window) DESC,p.id LIMIT 1) p ON true
      LEFT JOIN vexel_live.reference_heads h ON h.permission_id=p.id
        AND (NOT s.terms ? 'marketWindows' OR vexel_live.instrument_session(s.terms,statement_timestamp()))
      LEFT JOIN vexel_live.reference_control_heads control ON control.permission_id=p.id
      LEFT JOIN vexel_live.provider_observations o ON o.id=h.observation_id ORDER BY (s.id IS NULL),i.symbol LIMIT 500`)).rows;
  }

  async monitor() {
    return (await this.pool.query(`SELECT p.id,p.provider,p.symbol,p.instrument_id,active.id IS NOT NULL AS entitled,
      p.customer_display,p.derived_pricing,p.derived_display,upper(p.effective_window) AS expires,h.state->>'status' AS connection,
      control.action AS staff_control,
      o.source_at,o.received_at,h.valid_until,e.kind AS last_event,e.recorded_at AS last_event_at,
      (extract(epoch FROM o.received_at-o.source_at)*1000)::bigint AS latency_ms,
      (extract(epoch FROM clock_timestamp()-o.source_at)*1000)::bigint AS age_ms
      FROM vexel_live.reference_permissions p LEFT JOIN vexel_live.active_reference_permissions active USING(id)
      LEFT JOIN vexel_live.reference_heads h ON h.permission_id=p.id
      LEFT JOIN vexel_live.reference_control_heads control ON control.permission_id=p.id
      LEFT JOIN vexel_live.provider_observations o ON o.id=h.observation_id
      LEFT JOIN LATERAL(SELECT kind,recorded_at FROM vexel_live.provider_events WHERE permission_id=p.id ORDER BY id DESC LIMIT 1) e ON true
      ORDER BY p.provider,p.symbol LIMIT 500`)).rows;
  }
}
