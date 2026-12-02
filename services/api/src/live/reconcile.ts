import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { sumFxResiduals } from "./fx-residuals";
import { portfolioSnapshot,productConcentration } from "./account-portfolio";

/** Source-driven reconstruction. Run within a repeatable-read transaction for a stable cutoff. */
export async function reconcileLiveAccount(client:PoolClient,account:string,executableMarks?:readonly string[],includeResiduals=false) {
  const {rows}=await client.query(`WITH source AS (
    SELECT f.*,o.request,o.instrument_id,q.bid,q.ask,vexel_live.contract_multiplier(s.terms) AS contract_size,
      s.terms AS spec,b.currency,r.terms AS risk,c.precision,q.received_at AS quote_received_at,
      (o.request->>'lots')::numeric*CASE WHEN o.request->>'side'='buy' THEN 1 ELSE -1 END AS source_delta,
      CASE WHEN o.request->>'side'='buy' THEN q.ask ELSE q.bid END AS source_price,
      (q.origin='test_fixture' AND q.instrument_id=o.instrument_id AND q.spread_version_id=s.id AND q.entitlement_id=f.entitlement_id
        AND q.source_at<=q.received_at AND q.received_at<=f.executed_at AND f.executed_at<q.valid_until
        AND q.valid_until<=q.source_at+(s.terms->'pricing'->>'maxAgeMs')::integer*interval '1 millisecond'
        AND vexel_live.session_quote_matches(s.terms,q.reference_bid,q.reference_ask,q.bid,q.ask,q.source_at)
        AND vexel_live.instrument_session(s.terms,f.executed_at)
        AND EXISTS(SELECT 1 FROM vexel_live.trading_versions t JOIN vexel_live.trading_version_activations a ON a.version_id=t.id
          WHERE t.id=q.entitlement_id AND t.kind='test_entitlement' AND t.instrument_id=o.instrument_id
            AND t.effective_window @> f.executed_at AND a.activated_at<=f.executed_at
            AND NOT EXISTS (SELECT 1 FROM vexel_live.trading_version_retirements d
              WHERE d.version_id=t.id AND d.retired_at<=f.executed_at)
            AND t.terms->>'provider'=q.provider AND t.terms->>'feed'=q.feed AND t.terms->>'providerSymbol'=q.provider_symbol))
        AS quote_verified
    FROM vexel_live.orders o JOIN vexel_live.fills f ON f.order_id=o.id JOIN vexel_live.quotes q ON q.id=o.quote_id
    JOIN vexel_live.trading_versions s ON s.id=f.specification_id
    JOIN vexel_live.trading_versions r ON r.id=f.risk_policy_id
    JOIN vexel_live.account_books b ON b.account_id=o.account_id JOIN vexel_live.charts c ON c.id=b.chart_id
    WHERE o.account_id=$1
  ), reconstructed AS (
    SELECT *,sum(source_delta) OVER history AS quantity,first_value(source_price) OVER history AS open_price,
      first_value(source_delta) OVER history AS open_delta,row_number() OVER history AS expected_version,
      first_value(margin_at) OVER history AS opening_margin_at,first_value(risk) OVER history AS opening_risk
    FROM source WINDOW history AS (PARTITION BY position_id ORDER BY version ROWS UNBOUNDED PRECEDING)
  ), original AS (
    SELECT *,CASE WHEN expected_version=1 THEN 0 ELSE
      (source_price-open_price)*abs(source_delta)*sign(open_delta)*contract_size END AS original_pnl,
      vexel_live.account_original_commission($1,spec,currency,abs(source_delta),source_price) AS original_fee,
      coalesce(vexel_live.account_commission_terms($1,spec)->>'currency',currency) AS original_fee_currency,
      vexel_live.account_margin_requirement($1,specification_id,CASE WHEN opening_margin_at IS NOT NULL THEN opening_risk ELSE risk END,
        abs(quantity),currency,precision,coalesce(opening_margin_at,executed_at),open_price) AS expected_margin_evidence
    FROM reconstructed
  ), converted AS (
    SELECT *,vexel_live.convert_fx(specification_id,original_pnl,spec->>'profitCurrency',currency,precision,fx_at) AS expected_pnl_fx,
      vexel_live.convert_fx(specification_id,-original_fee,original_fee_currency,
        currency,precision,fx_at) AS expected_fee_fx,
      vexel_live.functional_fx(specification_id,original_pnl,spec->>'profitCurrency',fx_at) AS expected_functional_pnl,
      vexel_live.functional_fx(specification_id,-original_fee,original_fee_currency,fx_at)
        AS expected_functional_fee
    FROM original
  ), expected AS (
    SELECT *,CASE WHEN spec ? 'fx' THEN (expected_pnl_fx->>'amount')::numeric ELSE round(original_pnl,precision) END AS expected_pnl,
      CASE WHEN spec ? 'fx' THEN abs((expected_fee_fx->>'amount')::numeric) ELSE round(original_fee,precision) END AS expected_fee,
      (expected_margin_evidence->>'initial')::numeric AS expected_margin
    FROM converted
  ), financing AS (
    SELECT a.id,a.evidence AS actual,vexel_live.financing_evidence(a.batch_id,a.position_id) AS expected
    FROM vexel_live.financing_accruals a JOIN vexel_live.financing_postings p ON p.accrual_id=a.id WHERE a.account_id=$1
  ), reservation_evidence AS (
    SELECT i.id,i.instrument_id,origin.evidence->'policies'->>'risk_policy_id' AS policy_id,
      origin.evidence->'policies'->>'specification_id' AS spec_id,latest.recorded_at,
      latest.evidence->'terms' AS terms,latest.evidence->'terms'->>'lots' AS lots,reservation_quote.quote_id
    FROM vexel_live.staging_instructions i
    JOIN LATERAL (SELECT h.evidence FROM vexel_live.staging_instruction_history h
      WHERE h.instruction_id=i.id AND h.decision='placed' ORDER BY h.recorded_at,h.id LIMIT 1) origin ON true
    JOIN LATERAL (SELECT h.quote_id FROM vexel_live.staging_instruction_history h
      WHERE h.instruction_id=i.id AND h.decision IN ('placed','amended') ORDER BY h.recorded_at DESC,h.id DESC LIMIT 1) reservation_quote ON true
    JOIN LATERAL (SELECT h.decision,h.evidence,h.recorded_at FROM vexel_live.staging_instruction_history h
      WHERE h.instruction_id=i.id ORDER BY h.recorded_at DESC,h.id DESC LIMIT 1) latest ON true
    WHERE i.account_id=$1 AND origin.evidence->>'kind'<>'protection'
      AND (latest.decision IN ('placed','amended') OR latest.evidence->>'state' IN ('working','armed'))
  ), expected_reservations AS (
    SELECT e.id,e.instrument_id,r.id AS policy_id,e.lots::numeric,
      (vexel_live.account_margin_requirement($1,e.spec_id::uuid,r.terms,e.lots::numeric,b.currency,c.precision,
        coalesce((e.terms->>'marginCutoff')::timestamptz,e.recorded_at),
        greatest(q.ask,(e.terms->>'trigger')::numeric,(e.terms->>'limit')::numeric))->>'initial')::numeric AS amount
    FROM reservation_evidence e JOIN vexel_live.trading_versions r ON r.id::text=e.policy_id AND r.kind='risk'
    JOIN vexel_live.account_books b ON b.account_id=$1 JOIN vexel_live.charts c ON c.id=b.chart_id
    LEFT JOIN vexel_live.quotes q ON q.id=e.quote_id
    WHERE r.terms->>'pendingMargin'='reserve_fixed_v1'
  ), actual_reservations AS (
    SELECT instruction_id,instrument_id,risk_policy_id,lots,amount
    FROM vexel_live.pending_margin_reservations WHERE account_id=$1
  ), reservation_differences AS (
    (SELECT * FROM expected_reservations EXCEPT ALL SELECT * FROM actual_reservations)
    UNION ALL (SELECT * FROM actual_reservations EXCEPT ALL SELECT * FROM expected_reservations)
  ), expected_exposures AS (
    SELECT r.* FROM expected f CROSS JOIN LATERAL vexel_live.fx_recognition(f.id) r
  ), actual_exposures AS (
    SELECT * FROM vexel_live.fx_exposures WHERE account_id=$1
  ), exposure_differences AS (
    (SELECT * FROM expected_exposures EXCEPT ALL SELECT * FROM actual_exposures)
    UNION ALL (SELECT * FROM actual_exposures EXCEPT ALL SELECT * FROM expected_exposures)
  ), settlement_source AS (
    SELECT s.*,r.exposure_id,r.original,r.requester,r.created_at,
      coalesce(sum(r.original) OVER(PARTITION BY r.exposure_id ORDER BY s.cutoff,s.id
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS prior
    FROM vexel_live.fx_settlements s JOIN vexel_live.fx_settlement_requests r ON r.id=s.id
    JOIN actual_exposures e ON e.id=r.exposure_id
  ), fx_events AS (
    SELECT id FROM actual_exposures UNION ALL SELECT id FROM settlement_source
  ), expected_fx_journals AS (
    SELECT f.id,l.* FROM fx_events f CROSS JOIN LATERAL vexel_live.fx_exposure_movements(f.id) l
  ), actual_fx_journals AS (
    SELECT event_id,account_id,kind,chart_id,entity,currency,debit,credit,amount,functional_period_id
    FROM vexel_live.journals WHERE account_id=$1 AND kind IN ('fx_recognition','fx_settlement','fx_realized')
  ), fx_journal_differences AS (
    (SELECT * FROM expected_fx_journals EXCEPT ALL SELECT * FROM actual_fx_journals)
    UNION ALL (SELECT * FROM actual_fx_journals EXCEPT ALL SELECT * FROM expected_fx_journals)
  ), residuals AS (
    SELECT e.id AS event_id,l.* FROM expected e CROSS JOIN LATERAL (VALUES
      ('account','pnl',e.expected_pnl_fx),('account','commission',e.expected_fee_fx),
      ('functional','pnl',e.expected_functional_pnl),('functional','commission',e.expected_functional_fee)
    ) l(scope,kind,evidence) WHERE $3
    UNION ALL SELECT f.id,l.* FROM financing f CROSS JOIN LATERAL (VALUES
      ('account','financing',f.expected->'fx'),('functional','financing',f.expected->'functional')
    ) l(scope,kind,evidence) WHERE $3
  ), functional_financing_differences AS (
    (SELECT f.id,l.* FROM financing f CROSS JOIN LATERAL vexel_live.functional_financing_line(f.id,f.expected) l
      EXCEPT ALL SELECT j.accrual_id,j.chart_id,j.entity,j.currency,j.debit,j.credit,j.amount
        FROM vexel_live.functional_financing_journals j JOIN financing f ON f.id=j.accrual_id)
    UNION ALL
    (SELECT j.accrual_id,j.chart_id,j.entity,j.currency,j.debit,j.credit,j.amount
        FROM vexel_live.functional_financing_journals j JOIN financing f ON f.id=j.accrual_id
      EXCEPT ALL SELECT f.id,l.* FROM financing f CROSS JOIN LATERAL vexel_live.functional_financing_line(f.id,f.expected) l)
  ), expected_functional_trade AS (
    SELECT e.id AS event_id,l.* FROM expected e CROSS JOIN LATERAL
      vexel_live.functional_trade_lines(e.id,e.expected_functional_pnl,e.expected_functional_fee) l
  ), actual_functional_trade AS (
    SELECT event_id,kind,chart_id,entity,currency,debit,credit,amount,functional_period_id FROM vexel_live.journals
      WHERE account_id=$1 AND kind IN ('functional_pnl','functional_commission')
  ), functional_trade_differences AS (
    (SELECT * FROM expected_functional_trade EXCEPT ALL SELECT * FROM actual_functional_trade)
    UNION ALL (SELECT * FROM actual_functional_trade EXCEPT ALL SELECT * FROM expected_functional_trade)
  ), expected_postings AS (
    SELECT e.id AS event_id,j.kind,j.book,j.debit,j.credit,j.amount
    FROM expected e CROSS JOIN LATERAL (VALUES
      ('pnl','customer',CASE WHEN expected_pnl>0 THEN 'cash_control' ELSE 'customer_liability' END,
        CASE WHEN expected_pnl>0 THEN 'customer_liability' ELSE 'cash_control' END,abs(expected_pnl)),
      ('pnl','broker',CASE WHEN expected_pnl>0 THEN 'dealing' ELSE 'broker_control' END,
        CASE WHEN expected_pnl>0 THEN 'broker_control' ELSE 'dealing' END,abs(expected_pnl)),
      ('commission','customer','customer_liability','cash_control',expected_fee),
      ('commission','broker','broker_control','commission',expected_fee)
    ) j(kind,book,debit,credit,amount) WHERE j.amount>0
    UNION ALL SELECT id,'test_seed','customer','cash_control','customer_liability',amount FROM vexel_live.test_opening_evidence WHERE account_id=$1
    UNION ALL SELECT f.id,'financing',l.* FROM financing f
      CROSS JOIN LATERAL vexel_live.financing_lines((f.expected->'fx'->>'amount')::numeric) l
  ), actual_postings AS (
    SELECT event_id,kind,book,debit,credit,amount FROM vexel_live.journals WHERE account_id=$1
      AND kind NOT IN ('functional_pnl','functional_commission','fx_recognition','fx_settlement','fx_realized')
  ), posting_differences AS (
    (SELECT * FROM expected_postings EXCEPT ALL SELECT * FROM actual_postings)
    UNION ALL (SELECT * FROM actual_postings EXCEPT ALL SELECT * FROM expected_postings)
  ), current_positions AS (
    SELECT DISTINCT ON (position_id) * FROM expected ORDER BY position_id,version DESC
  ), marked AS (
    SELECT p.position_id,p.instrument_id,i.asset_class,p.open_price,p.quantity,q.id AS quote_id,p.spec,p.specification_id,p.currency,p.precision,
      p.contract_size,CASE WHEN p.quantity>0 THEN q.bid ELSE q.ask END AS mark_price,
      CASE WHEN t.id IS NOT NULL AND q.valid_until>clock_timestamp() AND q.spread_version_id=p.specification_id
        AND vexel_live.instrument_session(p.spec,statement_timestamp())
        AND ($2::uuid[] IS NULL OR q.id=ANY($2))
        AND q.source_at<=q.received_at AND q.received_at<=clock_timestamp()
        AND q.provider=t.terms->>'provider' AND q.feed=t.terms->>'feed' AND q.provider_symbol=t.terms->>'providerSymbol'
        AND clock_timestamp() >= (t.terms->>'sessionFrom')::timestamptz AND clock_timestamp() < (t.terms->>'sessionTo')::timestamptz
        THEN ((CASE WHEN p.quantity>0 THEN q.bid ELSE q.ask END)-p.open_price)*p.quantity*p.contract_size
      END AS original_pnl
    FROM current_positions p JOIN vexel_live.instruments i ON i.id=p.instrument_id LEFT JOIN LATERAL (
      SELECT * FROM vexel_live.quotes WHERE instrument_id=p.instrument_id ORDER BY sequence DESC LIMIT 1
    ) q ON true
    LEFT JOIN vexel_live.effective_trading_versions t ON t.id=q.entitlement_id AND t.kind='test_entitlement' AND q.origin='test_fixture'
    WHERE p.quantity<>0
  ), converted_marks AS (
    SELECT *,CASE WHEN spec ? 'fx' THEN vexel_live.convert_fx(specification_id,original_pnl,spec->>'profitCurrency',
      currency,precision,statement_timestamp()) END AS conversion,
      vexel_live.functional_fx(specification_id,original_pnl,spec->>'profitCurrency',statement_timestamp())
        AS functional_conversion FROM marked
  ), open_marks AS (
    SELECT *,CASE WHEN spec ? 'fx' THEN (conversion->>'amount')::numeric ELSE round(original_pnl,precision) END AS pnl
    FROM converted_marks
  ), currency_legs AS (
    SELECT m.position_id,l.currency,l.units
    FROM open_marks m CROSS JOIN LATERAL (VALUES
      (m.spec->>'baseCurrency',m.quantity*m.contract_size),
      (m.spec->>'quoteCurrency',-m.quantity*m.contract_size*m.mark_price)
    ) l(currency,units)
    WHERE m.pnl IS NOT NULL AND m.spec->>'exposureModel'='base_quote_v1' AND m.spec->>'method'='linear'
      AND m.spec->>'baseCurrency' ~ '^[A-Z]{3}$' AND m.spec->>'quoteCurrency' ~ '^[A-Z]{3}$'
      AND m.spec->>'baseCurrency'<>m.spec->>'quoteCurrency'
  ), currency_exposure AS (
    SELECT currency,trim_scale(sum(units))::text AS net,trim_scale(sum(abs(units)))::text AS gross,
      trim_scale(coalesce(sum(units) FILTER(WHERE units>0),0))::text AS "long",
      trim_scale(coalesce(-sum(units) FILTER(WHERE units<0),0))::text AS "short"
    FROM currency_legs GROUP BY currency
  ), exceptions AS (
    SELECT 'fill_mismatch' AS kind,id AS source_id FROM expected
      WHERE (price,delta,remaining,margin,pnl,commission,version)
        IS DISTINCT FROM (source_price,source_delta,quantity,expected_margin,expected_pnl,expected_fee,expected_version::integer)
        OR (version>1 AND (sign(open_delta)=sign(source_delta) OR quantity*open_delta<0 OR request->>'positionId' IS DISTINCT FROM position_id::text))
        OR price IS DISTINCT FROM (request->>'price')::numeric
    UNION ALL SELECT 'fx_evidence_mismatch',id FROM expected WHERE
      (spec ? 'fx' AND (expected_pnl_fx IS NULL OR expected_fee_fx IS NULL OR fx_at>executed_at
        OR ((spec->'fx') ? 'functionalCurrency' AND (expected_functional_pnl IS NULL OR expected_functional_fee IS NULL))
        OR fx_evidence IS DISTINCT FROM (jsonb_build_object('pnl',expected_pnl_fx,'commission',expected_fee_fx)||
          CASE WHEN (spec->'fx') ? 'functionalCurrency' THEN
            jsonb_build_object('functionalPnl',expected_functional_pnl,'functionalCommission',expected_functional_fee) ELSE '{}' END)))
      OR (NOT spec ? 'fx' AND fx_evidence IS NOT NULL)
    UNION ALL SELECT 'allocation_mismatch',e.id FROM expected e LEFT JOIN vexel_live.allocations a ON a.fill_id=e.id
      WHERE a.customer_lots IS DISTINCT FROM e.source_delta OR a.broker_lots IS DISTINCT FROM -e.source_delta
    UNION ALL SELECT 'missing_fill',o.id FROM vexel_live.orders o LEFT JOIN vexel_live.fills f ON f.order_id=o.id
      WHERE o.account_id=$1 AND o.decision='filled' AND f.id IS NULL
    UNION ALL SELECT 'posting_mismatch',event_id FROM posting_differences
    UNION ALL SELECT 'financing_evidence_mismatch',id FROM financing WHERE expected IS NULL OR actual IS DISTINCT FROM expected
    UNION ALL SELECT 'functional_financing_posting_mismatch',id FROM functional_financing_differences
    UNION ALL SELECT 'functional_trade_posting_mismatch',event_id FROM functional_trade_differences
    UNION ALL SELECT 'historical_quote_evidence_mismatch',id FROM expected WHERE quote_verified IS DISTINCT FROM true
    UNION ALL SELECT 'portfolio_risk_evidence_mismatch',o.id FROM vexel_live.orders o
      WHERE o.account_id=$1 AND o.request->'portfolioDecision'->>'gross' IS NOT NULL
        AND NOT vexel_live.verify_portfolio_evidence(o.account_id,o.request->'portfolioDecision')
    UNION ALL SELECT 'product_exposure_evidence_mismatch',o.id FROM vexel_live.orders o
      WHERE o.account_id=$1 AND o.request ? 'productExposure'
        AND NOT vexel_live.verify_product_concentration(o.account_id,o.request->'productExposure')
    UNION ALL SELECT 'product_exposure_evidence_missing',o.id FROM vexel_live.orders o
      JOIN vexel_live.fills f ON f.order_id=o.id
      WHERE o.account_id=$1 AND NOT o.request ? 'positionId' AND NOT o.request ? 'productExposure'
        AND EXISTS(SELECT 1 FROM vexel_live.product_concentration_policy(o.account_id,f.executed_at))
    UNION ALL SELECT 'product_exposure_evidence_mismatch',h.id FROM vexel_live.staging_instruction_history h
      JOIN vexel_live.staging_instructions i ON i.id=h.instruction_id
      WHERE i.account_id=$1 AND jsonb_typeof(h.evidence->'productExposure')='object'
        AND NOT vexel_live.verify_product_concentration(i.account_id,h.evidence->'productExposure')
    UNION ALL SELECT 'margin_evidence_mismatch',id FROM expected WHERE
      (expected_margin_evidence->>'mode' IN ('tiered_lots_v1','product_notional_v1') AND
        (margin_evidence IS DISTINCT FROM expected_margin_evidence OR margin_at IS DISTINCT FROM opening_margin_at
          OR (expected_version=1 AND (margin_at>executed_at OR margin_at<quote_received_at OR
            (fx_at IS NOT NULL AND margin_at<>fx_at)))))
      OR (expected_margin_evidence->>'mode'='fixed' AND margin_evidence IS NOT NULL)
    UNION ALL SELECT DISTINCT 'pending_margin_reservation_mismatch',id FROM reservation_differences
    UNION ALL SELECT 'fx_exposure_mismatch',id FROM exposure_differences
    UNION ALL SELECT 'fx_clearing_posting_mismatch',id FROM fx_journal_differences
    UNION ALL SELECT 'fx_settlement_mismatch',s.id FROM settlement_source s
      LEFT JOIN LATERAL vexel_live.fx_settlement_plan(s.exposure_id,s.original,s.prior,s.cutoff) p ON true
      WHERE (s.carrying,s.value,s.evidence) IS DISTINCT FROM (p.carrying,p.value,p.evidence) OR s.cutoff<s.created_at
        OR s.requester=s.approver
        OR NOT EXISTS(SELECT 1 FROM vexel_live.audit_outbox a WHERE a.event_id=s.id
          AND a.actor=s.approver AND a.kind='staging.fx.settled.v1')
        OR NOT EXISTS (SELECT 1 FROM actual_exposures e JOIN vexel_live.journals j ON j.id=e.source_journal
          JOIN vexel_live.functional_accounting_periods p ON p.entity=j.entity AND p.effective_window @> s.cutoff
          WHERE e.id=s.exposure_id AND NOT EXISTS(SELECT 1 FROM vexel_live.functional_accounting_closures c
            WHERE c.period_id=p.id AND c.recorded_at<=s.cutoff))
    UNION ALL SELECT CASE WHEN original_pnl IS NULL THEN 'valuation_unavailable' ELSE 'fx_valuation_unavailable' END,position_id
      FROM open_marks WHERE pnl IS NULL
  )
  SELECT trim_scale(coalesce((SELECT sum(amount) FROM vexel_live.test_opening_evidence WHERE account_id=$1),0)
    +coalesce((SELECT sum(expected_pnl-expected_fee) FROM expected),0)
    +coalesce((SELECT sum((expected->'fx'->>'amount')::numeric) FROM financing),0))::text AS "expectedBalance",
    trim_scale((SELECT balance FROM vexel_live.balances WHERE account_id=$1))::text AS "actualBalance",
    trim_scale(coalesce((SELECT sum(expected_pnl) FROM expected),0))::text AS "realizedPnl",
    trim_scale(coalesce((SELECT sum(expected_fee) FROM expected),0))::text AS commission,
    trim_scale(coalesce((SELECT sum((expected->'fx'->>'amount')::numeric) FROM financing),0))::text AS financing,
    coalesce((SELECT jsonb_agg(jsonb_build_object('batchId',b.id,'positionId',f.position_id,
      'status',CASE WHEN a.id IS NULL THEN 'accrual_pending' ELSE 'posting_pending' END) ORDER BY b.cutoff,f.position_id)
      FROM vexel_live.financing_batches b JOIN vexel_live.fills f ON f.version=1 AND f.specification_id=b.specification_id
      JOIN vexel_live.orders o ON o.id=f.order_id
      LEFT JOIN vexel_live.financing_accruals a ON a.batch_id=b.id AND a.position_id=f.position_id
      LEFT JOIN vexel_live.financing_postings p ON p.accrual_id=a.id
      WHERE o.account_id=$1 AND f.executed_at<b.cutoff AND p.accrual_id IS NULL
        AND (SELECT sum(h.delta) FROM vexel_live.fills h WHERE h.position_id=f.position_id AND h.executed_at<b.cutoff)<>0
    ),'[]') AS "financingPending",
    trim_scale(coalesce((SELECT sum(expected_margin) FROM current_positions),0))::text AS "usedMargin",
    CASE WHEN NOT EXISTS(SELECT 1 FROM current_positions WHERE quantity<>0 AND expected_margin_evidence->>'maintenance' IS NULL)
      THEN trim_scale(coalesce((SELECT sum((expected_margin_evidence->>'maintenance')::numeric) FROM current_positions WHERE quantity<>0),0))::text
    END AS "maintenanceMargin",
    trim_scale(coalesce((SELECT sum(amount) FROM vexel_live.pending_margin_reservations WHERE account_id=$1),0))::text AS "pendingMargin",
    CASE WHEN NOT EXISTS(SELECT 1 FROM open_marks WHERE pnl IS NULL)
      THEN trim_scale(coalesce((SELECT sum(pnl) FROM open_marks),0))::text END AS "unrealizedPnl",
    coalesce((SELECT jsonb_agg(jsonb_build_object('positionId',position_id,'quantity',trim_scale(quantity)::text,
      'openPrice',trim_scale(open_price)::text,'quoteId',quote_id,'pnl',trim_scale(pnl)::text,
      'originalPnl',trim_scale(original_pnl)::text,'profitCurrency',spec->>'profitCurrency','conversion',conversion,
      'functionalConversion',functional_conversion,
      'status',CASE WHEN original_pnl IS NOT NULL AND pnl IS NULL THEN 'fx_unavailable'
        WHEN pnl IS NULL THEN 'valuation_unavailable' ELSE 'current' END) ORDER BY position_id) FROM open_marks),'[]') AS positions,
    coalesce((SELECT jsonb_agg(to_jsonb(exposure) ORDER BY instrument_id) FROM (
      SELECT instrument_id,asset_class,trim_scale(sum(quantity))::text AS net_lots,trim_scale(sum(abs(quantity)))::text AS gross_lots
      FROM open_marks GROUP BY instrument_id,asset_class) exposure),'[]') AS exposure,
    CASE WHEN (SELECT count(DISTINCT position_id) FROM currency_legs)=(SELECT count(*) FROM open_marks)
      THEN coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY currency) FROM currency_exposure c),'[]') END AS "currencyExposure",
    coalesce((SELECT jsonb_agg(to_jsonb(exceptions) ORDER BY kind,source_id) FROM exceptions),'[]') AS exceptions,
    coalesce((SELECT jsonb_agg(r ORDER BY event_id,scope,kind) FROM (
      SELECT event_id,scope,kind,evidence->>'currency' AS currency,
        evidence->>'residualNumerator' AS numerator,evidence->>'denominator' AS denominator
      FROM residuals WHERE (evidence->>'residualNumerator')::numeric<>0 ORDER BY event_id,scope,kind LIMIT 251
    ) r),'[]') AS residuals`,[account,executableMarks ?? null,includeResiduals]);
  const {residuals,...row}=rows[0];
  const {evidence:_portfolioEvidence,...accountPortfolio}=await portfolioSnapshot(client,account,executableMarks ?? null);
  const productExposure=executableMarks ? await productConcentration(client,account,executableMarks) : null;
  const configured=accountPortfolio.status!=="unconfigured";
  const equity=(await client.query(`SELECT trim_scale($1::numeric+$2::numeric)::text AS equity,
    CASE WHEN NOT $8 OR $5::numeric IS NOT NULL THEN
      trim_scale($1::numeric+$2::numeric-greatest($3::numeric,$5::numeric))::text END AS "freeMargin",
    CASE WHEN NOT $8 OR $6::numeric IS NOT NULL THEN
      trim_scale($1::numeric+$2::numeric-greatest($3::numeric+$4::numeric,$6::numeric))::text END AS "availableMargin",
    CASE WHEN NOT $8 OR $5::numeric IS NOT NULL THEN trim_scale(greatest($3::numeric,$5::numeric))::text END AS "usedMargin",
    CASE WHEN NOT $8 OR $7::numeric IS NOT NULL THEN trim_scale(greatest($7::numeric,$9::numeric))::text END AS "maintenanceMargin",
    CASE WHEN (NOT $8 OR $5::numeric IS NOT NULL) AND greatest($3::numeric,$5::numeric)>0
      THEN trim_scale(round(100*($1::numeric+$2::numeric)/greatest($3::numeric,$5::numeric),4))::text END AS "marginLevel"`,
  [row.expectedBalance,row.unrealizedPnl,row.usedMargin,row.pendingMargin,accountPortfolio.openMargin?.initial ?? null,
    accountPortfolio.totalMargin?.initial ?? null,accountPortfolio.openMargin?.maintenance ?? null,configured,row.maintenanceMargin])).rows[0];
  const fxResiduals=includeResiduals ? {events:residuals.slice(0,250),totals:residuals.length<=250 ? sumFxResiduals(residuals) : null,
    truncated:residuals.length>250} : undefined;
  return {...row,...equity,accountPortfolio,productExposure,reconciled:row.expectedBalance===row.actualBalance && !row.exceptions.length,
    ...(fxResiduals ? {fxResiduals} : {})};
}

export async function recordLiveReconciliation(client:PoolClient,account:string,reviewer:string) {
  const report=await reconcileLiveAccount(client,account);
  const id=randomUUID();
  await client.query("INSERT INTO vexel_live.reconciliation_runs(id,account_id,started_by,report) VALUES($1,$2,$3,$4)",
    [id,account,reviewer,report]);
  for (const exception of report.exceptions as {kind:string;source_id:string}[]) {
    await client.query("INSERT INTO vexel_live.reconciliation_exceptions VALUES($1,$2,$3,$4,$5)",
      [randomUUID(),id,exception.source_id,exception.kind,exception.kind.endsWith("valuation_unavailable") ? "warning" : "critical"]);
  }
  if (report.expectedBalance!==report.actualBalance) {
    await client.query("INSERT INTO vexel_live.reconciliation_exceptions VALUES($1,$2,$3,'balance_mismatch','critical')",
      [randomUUID(),id,account]);
  }
  return {id,...report};
}
