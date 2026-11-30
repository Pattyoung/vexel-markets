import type { Pool,PoolClient } from "pg";
import { atoms,price, type Policy } from "../market/pricing";

// The same active, session-bound provenance is used for the ticket and its estimate.
// Execution independently revalidates these conditions under the writer's account/instrument locks.
export const quotes=`SELECT DISTINCT ON(q.instrument_id) q.id,q.instrument_id,q.bid,q.ask,q.reference_bid,q.reference_ask,
  q.valid_until,q.source_at,q.received_at,q.sequence,q.entitlement_id,q.provider,q.provider_symbol,q.spread_version_id,
  s.terms AS spec,r.terms AS risk,q.origin,clock_timestamp() AS checked_at,t.terms AS entitlement
  FROM vexel_live.quotes q
  JOIN vexel_live.effective_trading_versions s ON s.id=q.spread_version_id AND s.instrument_id=q.instrument_id AND s.kind='specification'
  JOIN vexel_live.effective_trading_versions t ON t.id=q.entitlement_id AND t.instrument_id=q.instrument_id AND t.kind='test_entitlement'
  JOIN vexel_live.effective_trading_versions r ON r.instrument_id=q.instrument_id AND r.kind='risk'
  JOIN vexel_live.effective_trading_versions e ON e.instrument_id=q.instrument_id AND e.kind='execution'
  WHERE vexel_live.fixture_evidence_allowed() AND q.origin='test_fixture'
    AND t.terms->>'provider'=q.provider AND t.terms->>'feed'=q.feed AND t.terms->>'providerSymbol'=q.provider_symbol
    AND s.terms->>'provider'=q.provider AND s.terms->>'feed'=q.feed
    AND e.terms @> '{"model":"instant","exactPrice":true}'::jsonb
    AND q.sequence=(SELECT max(latest.sequence) FROM vexel_live.quotes latest WHERE latest.instrument_id=q.instrument_id)
    AND q.source_at<=q.received_at AND q.received_at<=clock_timestamp() AND q.valid_until>clock_timestamp()
    AND vexel_live.instrument_session(s.terms,statement_timestamp())
    AND vexel_live.instrument_session(t.terms,statement_timestamp())
  ORDER BY q.instrument_id,q.sequence DESC`;

function session(row:{checked_at:Date;spec:Record<string,unknown>;entitlement:Record<string,unknown>}) {
  const now=row.checked_at.getTime();
  return [row.spec,row.entitlement].every(terms=>Date.parse(String(terms.sessionFrom))<=now && Date.parse(String(terms.sessionTo))>now);
}

export function verifiedQuote(row:Record<string,any>) {
  if (!session(row as Parameters<typeof session>[0])) return false;
  const policy=row.spec.pricing as Policy|undefined;
  if (!policy || !atoms(policy.tick) || ![policy.spreadTicks,policy.maxSpreadTicks,policy.recoveryTicks,policy.maxAgeMs,policy.futureSkewMs,policy.maxMoveBps]
    .every(value=>Number.isSafeInteger(value) && Number(value)>=0) || policy.spreadTicks<1 || policy.maxSpreadTicks!<policy.spreadTicks ||
    policy.recoveryTicks<2 || policy.maxAgeMs<=policy.futureSkewMs || policy.maxMoveBps<1) return false;
  const validUntil=row.valid_until.getTime(), source=row.source_at.getTime();
  if (validUntil>source+policy.maxAgeMs) return false;
  const computed=price(policy,{status:"available",reason:"staging",count:policy.recoveryTicks,epoch:row.instrument_id,validUntil},
    {raw:null,bid:row.reference_bid,ask:row.reference_ask,sourceAt:row.source_at.toISOString(),replayAt:source,
      receivedAt:row.received_at.getTime(),epoch:row.instrument_id},row.checked_at.getTime()).quote;
  return Boolean(computed && atoms(computed.bid)===atoms(row.bid) && atoms(computed.ask)===atoms(row.ask));
}

export async function executableStagingQuotes(database:Pool|PoolClient, instruments?:string[]) {
  const {rows}=await database.query(`SELECT q.*,trim_scale(bid)::text AS bid,trim_scale(ask)::text AS ask,
    trim_scale(ask-bid)::text AS spread,trim_scale(reference_bid)::text AS reference_bid,trim_scale(reference_ask)::text AS reference_ask,
    sequence::text AS sequence FROM (${quotes}) q WHERE ($1::uuid[] IS NULL OR q.instrument_id=ANY($1))`,[instruments ?? null]);
  return rows.filter(verifiedQuote).map(q=>({quoteId:q.id,instrumentId:q.instrument_id,bid:q.bid,ask:q.ask,spread:q.spread,
    referenceBid:q.reference_bid,referenceAsk:q.reference_ask,validUntil:q.valid_until,sourceAt:q.source_at,
    provider:q.provider,providerSymbol:q.provider_symbol,sequence:q.sequence,priceOrigin:"test_fixture"}));
}

/** The caller holds the account lock. All executions acquire instrument locks in UUID order. */
export async function lockStagingPortfolio(client:PoolClient,account:string,instrument:string) {
  const {rows}=await client.query<{id:string}>(`SELECT i.id FROM vexel_live.instruments i WHERE i.id=$2 OR EXISTS(
    SELECT 1 FROM vexel_live.positions p WHERE p.account_id=$1 AND p.remaining<>0 AND p.instrument_id=i.id
  ) ORDER BY i.id FOR UPDATE`,[account,instrument]);
  return rows.map(row=>row.id);
}
