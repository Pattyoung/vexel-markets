const scale = 10n ** 10n;

export function amount(value: string): bigint {
  if (!/^-?(?:0|[1-9][0-9]{0,29})(?:\.[0-9]{1,10})?$/.test(value)) throw new Error("Invalid risk decimal");
  const [whole, fraction = ""] = value.replace(/^-/, "").split(".");
  const absolute = BigInt(whole) * scale + BigInt(fraction.padEnd(10, "0"));
  return value.startsWith("-") ? -absolute : absolute;
}

function decimal(value: bigint) {
  const absolute = value < 0n ? -value : value;
  const fraction = (absolute % scale).toString().padStart(10, "0").replace(/0+$/, "");
  return `${value < 0n ? "-" : ""}${absolute / scale}${fraction ? "." + fraction : ""}`;
}

function nonnegative(value: string) {
  const result = amount(value);
  if (result < 0n) throw new Error("Expected nonnegative risk amount");
  return result;
}

function ratio(numerator: bigint, denominator: bigint) {
  return denominator > 0n ? { numerator: decimal(numerator), denominator: decimal(denominator) } : null;
}

export type Availability = "fresh" | "stale" | "feed_unavailable" | "gap_unvalidated";

export interface ValuedPosition {
  positionId: string;
  instrumentId: string;
  customerId: string;
  contractVersion: string;
  lots: string;
  grossNotional: string;
  customerFloatingPnl: string;
  brokerFloatingPnl: string;
  usedMargin: string;
}

type Evidence = { policyVersion: string; cutoff: string; currency: string; availability: Availability };
type Realized = { customerId: string; customerPnl: string; brokerPnl: string };

// Only call with independently reconciled positions valued under the named policy/cutoff.
function positionsById(positions: ValuedPosition[]) {
  const map = new Map<string, ValuedPosition>();
  for (const position of positions) {
    if (map.has(position.positionId) || amount(position.lots) === 0n) throw new Error("Duplicate or closed risk position");
    map.set(position.positionId, position);
  }
  return map;
}

function exposures(positions: ValuedPosition[]) {
  const groups = new Map<string, { instrumentId: string; contractVersion: string; long: bigint; short: bigint; notional: bigint }>();
  for (const p of positions) {
    const key = JSON.stringify([p.instrumentId, p.contractVersion]);
    const group = groups.get(key) ?? { instrumentId: p.instrumentId, contractVersion: p.contractVersion, long: 0n, short: 0n, notional: 0n };
    const lots = amount(p.lots);
    if (lots > 0n) group.long += lots;
    else group.short -= lots;
    group.notional += nonnegative(p.grossNotional);
    groups.set(key, group);
  }
  const gross = [...groups.values()].reduce((sum, group) => sum + group.notional, 0n);
  return { gross, rows: [...groups.values()].map(({ instrumentId, contractVersion, long, short, notional }) => ({
    instrumentId, contractVersion, customerLongLots: decimal(long), customerShortLots: decimal(short),
    customerNetLots: decimal(long - short), brokerNetLots: decimal(short - long), grossLots: decimal(long + short),
    grossNotional: decimal(notional), concentration: ratio(notional, gross),
  })) };
}

export function customerRisk(evidence: Evidence, input: {
  balance: string; positions: ValuedPosition[]; realizedPnl: string;
  equityAdjustment: string; reservedFunds: string; requiredMargin: string;
}) {
  const balance = amount(input.balance);
  const realizedPnl = decimal(amount(input.realizedPnl));
  if (evidence.availability !== "fresh") return { ...evidence, balance: decimal(balance), realizedPnl, valuation: null };
  positionsById(input.positions);
  const floating = input.positions.reduce((sum, p) => sum + amount(p.customerFloatingPnl), 0n);
  const used = input.positions.reduce((sum, p) => sum + nonnegative(p.usedMargin), 0n);
  const equity = balance + floating + amount(input.equityAdjustment);
  return { ...evidence, balance: decimal(balance), realizedPnl, valuation: {
    equity: decimal(equity), floatingPnl: decimal(floating), usedMargin: decimal(used),
    freeMargin: decimal(equity - used - nonnegative(input.reservedFunds)),
    marginLevel: ratio(equity, used), requiredMargin: decimal(nonnegative(input.requiredMargin)),
    exposure: exposures(input.positions).rows,
  } };
}

export function brokerRisk(evidence: Evidence, positions: ValuedPosition[], realized: Realized[], capital: string) {
  const realizedPnl = realized.reduce((sum, p) => sum + amount(p.brokerPnl), 0n);
  if (evidence.availability !== "fresh") return { ...evidence, realizedPnl: decimal(realizedPnl), valuation: null };
  positionsById(positions);
  const exposure = exposures(positions);
  const customerProfit = new Map<string, bigint>();
  const add = (id: string, pnl: string) => customerProfit.set(id, (customerProfit.get(id) ?? 0n) + amount(pnl));
  for (const p of positions) add(p.customerId, p.customerFloatingPnl);
  for (const p of realized) add(p.customerId, p.customerPnl);
  const profitable = [...customerProfit].filter(([, pnl]) => pnl > 0n);
  const totalProfit = profitable.reduce((sum, [, pnl]) => sum + pnl, 0n);
  return { ...evidence, realizedPnl: decimal(realizedPnl), valuation: {
    exposure: exposure.rows, aggregateGrossNotional: decimal(exposure.gross),
    capitalRelativeExposure: ratio(exposure.gross, nonnegative(capital)),
    unrealizedPnl: decimal(positions.reduce((sum, p) => sum + amount(p.brokerFloatingPnl), 0n)),
    customerProfitConcentration: profitable.map(([customerId, pnl]) => ({ customerId, share: ratio(pnl, totalProfit) })),
  } };
}

export function stress(evidence: Evidence, baseline: ValuedPosition[], scenarios: { id: string; positions: ValuedPosition[] }[]) {
  if (evidence.availability !== "fresh") return null;
  const current = positionsById(baseline);
  const before = baseline.reduce((sum, p) => sum + amount(p.brokerFloatingPnl), 0n);
  return scenarios.map(scenario => {
    const shocked = positionsById(scenario.positions);
    if (shocked.size !== current.size || [...current].some(([id, p]) => {
      const s = shocked.get(id);
      return !s || s.instrumentId !== p.instrumentId || s.customerId !== p.customerId ||
        s.contractVersion !== p.contractVersion || amount(s.lots) !== amount(p.lots);
    })) throw new Error("Stress scenario must revalue the same positions");
    const after = scenario.positions.reduce((sum, p) => sum + amount(p.brokerFloatingPnl), 0n);
    return { id: scenario.id, brokerPnlChange: decimal(after - before), grossNotional: decimal(exposures(scenario.positions).gross) };
  });
}
