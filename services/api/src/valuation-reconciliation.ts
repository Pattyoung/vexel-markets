import type { PoolClient } from "pg";
import { effectiveAuthority } from "./execution/authority";
import { entitledQuote, portfolio } from "./execution/governed";
import { accountConversionPolicy, convert, isCurrency } from "./fx";

export async function reconcileValuation(client: PoolClient, account: string) {
  const {rows:[clock]}=await client.query<{at:Date}>("SELECT clock_timestamp() AS at");
  const {rows:[balance]}=await client.query<{currency:string;balance:string}>(`SELECT t.currency,
    coalesce(sum(CASE l.side WHEN 'credit' THEN l.amount ELSE -l.amount END),0)::text AS balance
    FROM vexel.accounting_assignments a JOIN vexel.trading_accounts t ON t.id=a.account_id
    LEFT JOIN vexel.entity_ledger_lines l ON l.account_id=a.account_id AND l.book='customer'
    WHERE a.account_id=$1 GROUP BY t.currency`,[account]);
  if (!balance) return undefined;
  const {rows}=await client.query(`WITH rebuilt AS (
    SELECT f.position_id, sum(CASE WHEN o.side='buy' THEN o.lots ELSE -o.lots END) AS lots
    FROM vexel.execution_fills f JOIN vexel.order_decisions o ON o.id=f.order_id
    WHERE o.account_id=$1 GROUP BY f.position_id HAVING sum(CASE WHEN o.side='buy' THEN o.lots ELSE -o.lots END)<>0
  )
  SELECT p.position_id,o.instrument_id,p.lots::text,s.terms,q.id AS quote,
    trim_scale(CASE WHEN p.lots>0 THEN q.bid ELSE q.ask END)::text AS mark,
    opening.price::text AS entry,
    (SELECT remaining_margin::text FROM vexel.execution_fills WHERE position_id=p.position_id
      ORDER BY position_version DESC LIMIT 1) AS margin
  FROM rebuilt p JOIN vexel.execution_fills opening ON opening.position_id=p.position_id AND opening.position_version=1
  JOIN vexel.order_decisions o ON o.id=opening.order_id JOIN vexel.trading_versions s ON s.id=opening.contract_version
  LEFT JOIN vexel.market_heads h ON h.instrument_id=o.instrument_id
  LEFT JOIN vexel.broker_quotes q ON q.id::text=h.state->>'quoteId'
  ORDER BY p.position_id`,[account]);
  const policy=await accountConversionPolicy(client,account,balance.currency);
  const exceptions:{sourceId:string;reason:string;expected?:string;actual?:string}[]=[];
  const figures=[];
  for (const row of rows) {
    const authority=await effectiveAuthority(client,row.instrument_id);
    if (!row.quote || !authority || !await entitledQuote(client,row.instrument_id,row.quote,authority)) {
      exceptions.push({sourceId:row.position_id,reason:"valuation_mark_unavailable"});
      continue;
    }
    if (row.terms.method!=="linear" || !isCurrency(row.terms.profitCurrency) || !policy) {
      exceptions.push({sourceId:row.position_id,reason:"valuation_policy_unavailable"});
      continue;
    }
    const {rows:[mark]}=await client.query(`SELECT trim_scale(($1::numeric-$2::numeric)*$3::numeric
      *$4::numeric)::text AS pnl`,[row.mark,row.entry,row.lots,row.terms.contractSize]);
    const changed=await convert(client,policy,row.terms.profitCurrency,balance.currency,mark.pnl,clock.at);
    if (!changed) {
      exceptions.push({sourceId:row.position_id,reason:"valuation_rate_unavailable"});
      continue;
    }
    figures.push({pnl:changed.amount,margin:row.margin});
  }
  if (exceptions.length) return {mode:"demo",account,reconciled:false,exceptions};
  const {rows:[expected]}=await client.query(`WITH amount AS (
    SELECT coalesce(sum(pnl),0) AS pnl,coalesce(sum(margin),0) AS margin
    FROM jsonb_to_recordset($1) AS p(pnl numeric,margin numeric)
  )
  SELECT trim_scale(pnl)::text AS "unrealizedPnl",trim_scale(margin)::text AS "usedMargin",
    trim_scale($2::numeric+pnl)::text AS equity,trim_scale($2::numeric+pnl-margin)::text AS "freeMargin" FROM amount`,
  [JSON.stringify(figures),balance.balance]);
  const actual=await portfolio(client,account);
  for (const [name,value] of Object.entries(expected)) {
    const observed=name==="usedMargin" ? actual.usedMargin : (actual.valuation as Record<string,unknown> | null)?.[name];
    if (observed!==value) exceptions.push({sourceId:account,reason:name+"_mismatch",expected:String(value),actual:String(observed ?? "unavailable")});
  }
  return {mode:"demo",account,reconciled:exceptions.length===0,expected,exceptions};
}
