import { Injectable } from "@nestjs/common";
import type { PoolClient } from "pg";
import { effectiveAuthority, type Authority } from "./authority";
import { prepareSpread } from "../entity-accounting";
import { commission } from "../charges";
import { accountConversionPolicy, convert, financeVersion, isCurrency, settlement } from "../fx";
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
    WHERE q.id=$1 AND q.instrument_id=$2 AND h.state->>'status'='available' AND r.provider='sourced-replay'
      AND h.state->>'quoteId'=q.id::text AND h.policy_id=q.policy_id AND q.valid_until>clock_timestamp()
      AND r.provider=$3 AND r.dataset=$4 AND r.replay_at + $5::integer*interval '1 millisecond'>clock_timestamp()
      AND clock_timestamp()>=$6::timestamptz AND clock_timestamp()<$7::timestamptz
      AND clock_timestamp()>=$8::timestamptz AND clock_timestamp()<$9::timestamptz) AS valid`,
  [quote,instrument,t.provider,t.feed,t.maxAgeMs,s.sessionFrom,s.sessionTo,t.sessionFrom,t.sessionTo]);
  return row.valid;
}

export async function portfolio(client: PoolClient, account: string) {
  const { rows: [balance] } = await client.query(`SELECT b.currency,trim_scale(b.balance)::text AS balance,
    trim_scale(t.realized_pnl)::text AS "realizedPnl",trim_scale(t.used_margin)::text AS "usedMargin"
    FROM vexel.effective_account_balances b JOIN vexel.trade_account_totals t USING (account_id) WHERE b.account_id=$1`, [account]);
  const { rows } = await client.query(`SELECT p.position_id,p.instrument_id,p.remaining_lots::text,p.contract_version,
    s.terms AS spec, q.id AS quote, CASE WHEN p.remaining_lots>0 THEN q.bid ELSE q.ask END AS mark,
    first_fill.price AS entry, first_fill.fx_settlement_required AS governed_fx
    FROM vexel.execution_positions p
    JOIN vexel.execution_fills first_fill ON first_fill.position_id=p.position_id AND first_fill.position_version=1
    LEFT JOIN vexel.trading_versions s ON s.id=p.contract_version AND s.instrument_id=p.instrument_id AND s.kind='specification'
    LEFT JOIN vexel.market_heads h ON h.instrument_id=p.instrument_id
    LEFT JOIN vexel.broker_quotes q ON q.id=(h.state->>'quoteId')::uuid AND q.policy_id=h.policy_id
    WHERE p.account_id=$1 AND p.remaining_lots<>0 ORDER BY p.instrument_id,p.position_id`, [account]);
  const policy = await accountConversionPolicy(client,account,balance.currency);
  const {rows:[cutoff]} = await client.query<{at:Date}>("SELECT clock_timestamp() AS at");
  const marks = [];
  for (const row of rows) {
    const authority = await effectiveAuthority(client,row.instrument_id);
    if (!authority || !row.quote || row.spec?.method !== "linear" || !isCurrency(row.spec?.profitCurrency)
        || !nonzero(row.spec.contractSize) || !await entitledQuote(client,row.instrument_id,row.quote,authority)) {
      return { ...balance, valuation: null, reason: "governed_mark_unavailable" };
    }
    const {rows:[amounts]} = await client.query(`SELECT
      trim_scale(($1::numeric-$2::numeric)*$3::numeric*$4::numeric)::text AS pnl,
      trim_scale(abs($3::numeric)*$1::numeric*$4::numeric)::text AS notional`,
    [row.mark,row.entry,row.remaining_lots,row.spec.contractSize]);
    let pnl = amounts.pnl, notional = amounts.notional, functional = amounts.notional;
    const profit = row.spec.profitCurrency;
    if (policy && isCurrency(policy.terms.functionalCurrency)) {
      const markedPnl = await convert(client,policy,profit,balance.currency,pnl,cutoff.at);
      const accountNotional = await convert(client,policy,profit,balance.currency,notional,cutoff.at);
      const functionalNotional = await convert(client,policy,profit,policy.terms.functionalCurrency,functional,cutoff.at);
      if (!markedPnl || !accountNotional || !functionalNotional) {
        return { ...balance,valuation:null,reason:"accounting_rate_unavailable" };
      }
      pnl=markedPnl.amount;
      notional=accountNotional.amount;
      functional=functionalNotional.amount;
    } else if (profit!=="USD" || balance.currency!=="USD" || policy || row.governed_fx) {
      return { ...balance,valuation:null,reason:"accounting_rate_unavailable" };
    }
    marks.push({ instrument:row.instrument_id,lots:row.remaining_lots,pnl,notional,functional });
  }
  const { rows: [valuation] } = await client.query(`WITH m AS (
    SELECT * FROM jsonb_to_recordset($1) AS m(instrument uuid,lots numeric,pnl numeric,notional numeric,functional numeric)
  ), totals AS (
    SELECT coalesce(sum(m.pnl),0) AS pnl FROM m
  ), exposure AS (
    SELECT instrument,trim_scale(sum(lots))::text AS "netLots",trim_scale(sum(abs(lots)))::text AS "grossLots",
      trim_scale(sum(notional))::text AS "grossNotional",trim_scale(sum(functional))::text AS "functionalNotional" FROM m GROUP BY instrument
  )
  SELECT trim_scale(pnl)::text AS "unrealizedPnl",trim_scale($2::numeric+pnl)::text AS equity,
    trim_scale($2::numeric+pnl-$3::numeric)::text AS "freeMargin",
    CASE WHEN $3::numeric>0 THEN jsonb_build_object('equity',trim_scale($2::numeric+pnl)::text,'usedMargin',$3::text) END AS "marginLevel",
    CASE WHEN $3::numeric>0 THEN trim_scale(round(100*($2::numeric+pnl)/$3::numeric,2))::text END AS "marginLevelPercent",
    coalesce((SELECT jsonb_agg(to_jsonb(exposure) ORDER BY instrument) FROM exposure),'[]'::jsonb) AS exposure
  FROM totals`, [JSON.stringify(marks),balance.balance,balance.usedMargin]);
  return { ...balance, valuation: { ...valuation, valuedAt:cutoff.at, functionalCurrency:policy?.terms.functionalCurrency ?? "USD" } };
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
        || s?.method !== "linear" || !isCurrency(s.profitCurrency) || !["none","governed"].includes(s.feeTreatment) || !["none","governed"].includes(s.financingTreatment)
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
    const {rows:[assignment]}=await client.query(`SELECT a.*,c.id AS chart_id,c.terms AS chart
      FROM vexel.accounting_assignments a LEFT JOIN vexel.effective_finance_versions c
      ON c.kind='chart' AND c.scope=a.entity WHERE a.account_id=$1`,[request.account]);
    const policy = await accountConversionPolicy(client,request.account,state.currency);
    if (assignment && (assignment.account_type==="cash" || !assignment.chart_id || !policy
      || policy.terms.functionalCurrency!==assignment.chart.functionalCurrency)) return undefined;
    if ((!policy && (state.currency!=="USD" || s.profitCurrency!=="USD"))
      || (state.currency!=="USD" && r.marginCurrency!==state.currency)
      || (r.marginCurrency!==undefined && r.marginCurrency!==state.currency)) return undefined;
    const { rows: [plan] } = await client.query(`SELECT
      trim_scale((CASE WHEN $1::numeric=0 THEN $2::numeric ELSE abs($1::numeric)-$2::numeric END)*CASE WHEN $1::numeric=0 THEN $3::numeric ELSE
        (SELECT (v.terms->>'fixedMarginPerLot')::numeric FROM vexel.execution_fills f
         JOIN vexel.trading_versions v ON v.id=f.risk_version_id WHERE f.position_id=$6 AND f.position_version=1)
      END)::text AS margin,
      trim_scale(coalesce((SELECT ($4::numeric-f.price)*sign($1::numeric)*$2::numeric*$5::numeric FROM vexel.execution_fills f
        WHERE position_id=$6 AND position_version=1),0))::text AS raw,
      (SELECT trim_scale((bid-ask)*$2::numeric*$5::numeric)::text FROM vexel.broker_quotes WHERE id=$11) AS spread,
      ($1::numeric<>0 OR ( (SELECT coalesce(sum(abs(remaining_lots)),0) FROM vexel.execution_positions WHERE instrument_id=$7)+$2::numeric <= $8::numeric
        AND (SELECT coalesce(sum(abs(remaining_lots)),0) FROM vexel.execution_positions WHERE instrument_id=$7 AND account_id=$9)+$2::numeric <= $10::numeric)) AS allowed`,
    [position?.remaining_lots ?? "0",request.lots,r.fixedMarginPerLot,request.price,s.contractSize,request.positionId ?? null,
      request.instrument,r.maxGrossLots,request.account,r.maxAccountLots,request.quote]);
    if (!plan.allowed || plan.margin===null) return "risk_rejected" as const;
    const {rows:[clock]} = await client.query<{at:Date}>("SELECT clock_timestamp() AS at");
    const fx = policy ? await settlement(client,policy,s.profitCurrency,state.currency,plan.raw,clock.at) : undefined;
    const spread = policy ? await convert(client,policy,s.profitCurrency,state.currency,plan.spread,clock.at) : undefined;
    if (policy && (!fx || !spread)) return "risk_rejected" as const;
    if (s.financingTreatment==="governed" && (typeof s.financingScope!=="string"
      || !await financeVersion(client,"financing",s.financingScope))) return undefined;
    const feeScope=typeof s.commissionScope==="string" && assignment
      ? s.commissionScope+":"+assignment.account_type : s.commissionScope;
    const fee = s.feeTreatment==="governed" && typeof feeScope==="string"
      ? await commission(client,feeScope,state.currency,s.profitCurrency,position ? "close" : "open",
        request.lots,request.price,s.contractSize,clock.at,policy) : undefined;
    if (s.feeTreatment==="governed" && (!fee || (assignment && fee.chartId!==assignment.chart_id))) return undefined;
    const recognize=assignment?.chart?.spreadRecognition==="markup_reclassification";
    if (assignment?.chart?.spreadRecognition && !recognize && assignment.chart.spreadRecognition!=="embedded") return undefined;
    const spreadPosting=recognize && policy
      ? await prepareSpread(client,policy,s.profitCurrency,String(policy.terms.functionalCurrency),
        request.quote,request.side,request.lots,s.contractSize,clock.at) : undefined;
    if (recognize && !spreadPosting) return undefined;
    const {rows:[money]} = await client.query(`SELECT round($1::numeric,2)::text AS legacy,
      $2::numeric >= $3::numeric-$4::numeric-$5::numeric AS funded`,
    [plan.raw,state.valuation.freeMargin,plan.margin,spread?.amount ?? plan.spread,fee?.fx.account.amount ?? "0"]);
    if (!position && !money.funded) return "risk_rejected" as const;
    const pnl = fx?.account.amount ?? money.legacy;
    if (!(await client.query("SELECT $1::numeric+$2::numeric+$3::numeric>=0 AS nonnegative",[state.balance,pnl,fee?.fx.account.amount ?? "0"])).rows[0].nonnegative) {
      return "risk_rejected" as const;
    }
    const negative = pnl.startsWith("-");
    const nonzeroPnl = !fx && /[1-9]/.test(pnl);
    const pair = (debit: string,credit: string) => negative ? { debit,credit } : { debit: credit,credit: debit };
    return {
      contractVersion: position?.contract_version ?? a.specification.id,
      entitlementVersion: a.entitlement.id, policyVersion: a.execution.id, riskVersion: a.risk.id,
      remainingMargin: plan.margin, realizedPnl: fx ? "0" : pnl, fx, fee, spreadPosting,
      postings: nonzeroPnl ? { customer: pair("virtual_liability",e.customerOffset as string),
        broker: pair(e.brokerSettlement as string,e.brokerPnl as string) } : undefined,
    };
  }
}
