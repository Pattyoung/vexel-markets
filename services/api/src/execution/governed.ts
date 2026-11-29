import { Injectable } from "@nestjs/common";
import type { PoolClient } from "pg";
import { effectiveAuthority, type Authority } from "./authority";
import type { ExecutionPolicy, ExecutionRequest } from "./writer";

const decimal = /^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,10})?$/;
function nonzero(value: unknown): value is string {
  return typeof value === "string" && decimal.test(value) && /[1-9]/.test(value);
}

function validInstant(value: unknown): value is string {
  return typeof value === "string" && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
}

export async function entitledQuote(client: PoolClient, instrument: string, quote: string, authority: Authority) {
  const t = authority.entitlement.terms;
  const s = authority.specification.terms;
  if (typeof t.provider !== "string" || typeof t.feed !== "string" || t.permission !== "demo_execution"
      || t.redistribution !== true || !Number.isSafeInteger(t.maxAgeMs)
      || Number(t.maxAgeMs) <= 0 || Number(t.maxAgeMs) > 2147483647
      || s.provider !== t.provider || s.feed !== t.feed) return false;
  if (![s,t].every(terms => validInstant(terms.sessionFrom) && validInstant(terms.sessionTo))) return false;
  const { rows: [row] } = await client.query(`SELECT EXISTS (
    SELECT 1 FROM vexel.broker_quotes q JOIN vexel.reference_ticks r ON r.id=q.reference_id
    JOIN vexel.market_heads h ON h.instrument_id=q.instrument_id JOIN vexel.instruments i ON i.id=q.instrument_id AND i.listed
    WHERE q.id=$1 AND q.instrument_id=$2 AND h.state->>'status'='available'
      AND h.state->>'quoteId'=q.id::text AND h.policy_id=q.policy_id AND q.valid_until>clock_timestamp()
      AND r.provider=$3 AND r.dataset=$4 AND r.replay_at + $5::integer*interval '1 millisecond'>clock_timestamp()
      AND clock_timestamp()>=$6::timestamptz AND clock_timestamp()<$7::timestamptz
      AND clock_timestamp()>=$8::timestamptz AND clock_timestamp()<$9::timestamptz) AS valid`,
  [quote,instrument,t.provider,t.feed,t.maxAgeMs,s.sessionFrom,s.sessionTo,t.sessionFrom,t.sessionTo]);
  return row.valid;
}

export async function portfolio(client: PoolClient, account: string) {
  const { rows: [balance] } = await client.query(`SELECT trim_scale(b.balance)::text AS balance,
    trim_scale(t.realized_pnl)::text AS "realizedPnl",trim_scale(t.used_margin)::text AS "usedMargin"
    FROM vexel.account_balances b JOIN vexel.trade_account_totals t USING (account_id) WHERE b.account_id=$1`, [account]);
  const { rows } = await client.query(`SELECT p.position_id,p.instrument_id,p.remaining_lots::text,p.contract_version,
    s.terms AS spec, q.id AS quote, CASE WHEN p.remaining_lots>0 THEN q.bid ELSE q.ask END AS mark,
    first_fill.price AS entry
    FROM vexel.execution_positions p
    JOIN vexel.execution_fills first_fill ON first_fill.position_id=p.position_id AND first_fill.position_version=1
    LEFT JOIN vexel.trading_versions s ON s.id=p.contract_version AND s.instrument_id=p.instrument_id AND s.kind='specification'
    LEFT JOIN vexel.market_heads h ON h.instrument_id=p.instrument_id
    LEFT JOIN vexel.broker_quotes q ON q.id=(h.state->>'quoteId')::uuid AND q.policy_id=h.policy_id
    WHERE p.account_id=$1 AND p.remaining_lots<>0 ORDER BY p.instrument_id,p.position_id`, [account]);
  const marks = [];
  for (const row of rows) {
    const authority = await effectiveAuthority(client,row.instrument_id);
    if (!authority || !row.quote || row.spec?.method !== "linear" || row.spec?.profitCurrency !== "USD"
        || !nonzero(row.spec.contractSize) || !await entitledQuote(client,row.instrument_id,row.quote,authority)) {
      return { ...balance, valuation: null, reason: "governed_mark_unavailable" };
    }
    marks.push({ instrument: row.instrument_id, lots: row.remaining_lots,
      entry: row.entry, mark: row.mark, size: row.spec.contractSize });
  }
  const { rows: [valuation] } = await client.query(`WITH m AS (
    SELECT * FROM jsonb_to_recordset($1) AS m(instrument uuid,lots numeric,entry numeric,mark numeric,size numeric)
  ), totals AS (
    SELECT coalesce(sum((mark-entry)*lots*size),0) AS pnl FROM m
  ), exposure AS (
    SELECT instrument,trim_scale(sum(lots))::text AS "netLots",trim_scale(sum(abs(lots)))::text AS "grossLots",
      trim_scale(sum(abs(lots)*mark*size))::text AS "grossNotional" FROM m GROUP BY instrument
  )
  SELECT trim_scale(pnl)::text AS "unrealizedPnl",trim_scale($2::numeric+pnl)::text AS equity,
    trim_scale($2::numeric+pnl-$3::numeric)::text AS "freeMargin",
    CASE WHEN $3::numeric>0 THEN jsonb_build_object('equity',trim_scale($2::numeric+pnl)::text,'usedMargin',$3::text) END AS "marginLevel",
    coalesce((SELECT jsonb_agg(to_jsonb(exposure) ORDER BY instrument) FROM exposure),'[]'::jsonb) AS exposure
  FROM totals`, [JSON.stringify(marks),balance.balance,balance.usedMargin]);
  return { ...balance, valuation };
}

@Injectable()
export class GovernedExecution implements ExecutionPolicy {
  async evaluate(client: PoolClient, request: ExecutionRequest, position: { contract_version: string; remaining_lots: string } | undefined) {
    const a = await effectiveAuthority(client,request.instrument);
    if (!a || !await entitledQuote(client,request.instrument,request.quote,a)) return undefined;
    const e = a.execution.terms;
    const r = a.risk.terms;
    const { rows: [contract] } = await client.query(`SELECT terms FROM vexel.trading_versions
      WHERE id=$1 AND instrument_id=$2 AND kind='specification'`, [position?.contract_version ?? a.specification.id,request.instrument]);
    const s = contract?.terms;
    if (e.model !== "instant" || e.marketOrders !== true || e.exactPrice !== true || e.settlementRounding !== "half_away_from_zero"
        || s?.method !== "linear" || s.profitCurrency !== "USD" || s.feeTreatment !== "none" || s.financingTreatment !== "none"
        || ![s.contractSize,s.minLots,s.maxLots,s.lotStep,s.tickSize,r.fixedMarginPerLot,r.maxGrossLots,r.maxAccountLots].every(nonzero)
        || !Number.isInteger(s.pricePrecision) || s.pricePrecision < 0 || s.pricePrecision > 10) return undefined;
    if (![e.customerOffset,e.brokerSettlement,e.brokerPnl].every(code => typeof code === "string" && /^[a-z_]{1,100}$/.test(code as string))
        || e.customerOffset === "virtual_liability" || e.brokerSettlement === e.brokerPnl) return undefined;
    const { rows: [check] } = await client.query(`SELECT $1::numeric BETWEEN $2::numeric AND $3::numeric
      AND mod($1::numeric,$4::numeric)=0 AND mod($5::numeric,$6::numeric)=0 AND scale(trim_scale($5::numeric))<=$7 AS valid`,
    [request.lots,s.minLots,s.maxLots,s.lotStep,request.price,s.tickSize,s.pricePrecision]);
    if (!check.valid) return "risk_rejected" as const;
    const state = await portfolio(client,request.account);
    if (!state.valuation) return "risk_rejected" as const;
    const { rows: [plan] } = await client.query(`SELECT
      trim_scale((CASE WHEN $1::numeric=0 THEN $2::numeric ELSE abs($1::numeric)-$2::numeric END)*CASE WHEN $1::numeric=0 THEN $3::numeric ELSE
        (SELECT (v.terms->>'fixedMarginPerLot')::numeric FROM vexel.execution_fills f
         JOIN vexel.trading_versions v ON v.id=f.risk_version_id WHERE f.position_id=$6 AND f.position_version=1)
      END)::text AS margin,
      round(coalesce((SELECT ($4::numeric-f.price)*sign($1::numeric)*$2::numeric*$5::numeric FROM vexel.execution_fills f
        WHERE position_id=$6 AND position_version=1),0),2)::text AS pnl,
      ($1::numeric<>0 OR ($7::numeric >= $2::numeric*$3::numeric + (SELECT (ask-bid)*$2::numeric*$5::numeric FROM vexel.broker_quotes WHERE id=$12)
        AND (SELECT coalesce(sum(abs(remaining_lots)),0) FROM vexel.execution_positions WHERE instrument_id=$8)+$2::numeric <= $9::numeric
        AND (SELECT coalesce(sum(abs(remaining_lots)),0) FROM vexel.execution_positions WHERE instrument_id=$8 AND account_id=$10)+$2::numeric <= $11::numeric)) AS allowed`,
    [position?.remaining_lots ?? "0",request.lots,r.fixedMarginPerLot,request.price,s.contractSize,request.positionId ?? null,
      state.valuation.freeMargin,request.instrument,r.maxGrossLots,request.account,r.maxAccountLots,request.quote]);
    if (!plan.allowed || plan.margin===null) return "risk_rejected" as const;
    if (!(await client.query("SELECT $1::numeric+$2::numeric>=0 AS nonnegative",[state.balance,plan.pnl])).rows[0].nonnegative) {
      return "risk_rejected" as const;
    }
    const negative = plan.pnl.startsWith("-");
    const nonzeroPnl = /[1-9]/.test(plan.pnl);
    const pair = (debit: string,credit: string) => negative ? { debit,credit } : { debit: credit,credit: debit };
    return {
      contractVersion: position?.contract_version ?? a.specification.id,
      entitlementVersion: a.entitlement.id, policyVersion: a.execution.id, riskVersion: a.risk.id,
      remainingMargin: plan.margin, realizedPnl: plan.pnl,
      postings: nonzeroPnl ? { customer: pair("virtual_liability",e.customerOffset as string),
        broker: pair(e.brokerSettlement as string,e.brokerPnl as string) } : undefined,
    };
  }
}
