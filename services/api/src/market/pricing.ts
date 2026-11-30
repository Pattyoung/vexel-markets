export interface Policy {
  tick: string;
  spreadTicks: number;
  maxSpreadTicks?: number | null;
  maxAgeMs: number;
  futureSkewMs: number;
  maxMoveBps: number;
  recoveryTicks: number;
  sessionSpreads?: {from:string;to:string;addTicks:number}[];
}

export interface Observation {
  raw: unknown;
  bid: unknown;
  ask: unknown;
  sourceAt: unknown;
  replayAt: number;
  receivedAt: number;
  epoch: string;
  sourceSequence?: string;
}

export interface FeedState {
  status: "unavailable" | "recovering" | "available";
  reason: string;
  count: number;
  midpointSum?: string;
  epoch?: string;
  lastSourceAt?: number;
  lastSourceSequence?: string;
  validUntil?: number;
  quoteId?: string;
}

export function unavailable(reason: string, prior?: FeedState): FeedState {
  return { status: "unavailable", reason, count: 0, midpointSum: prior?.midpointSum, epoch: prior?.epoch, lastSourceAt: prior?.lastSourceAt,
    lastSourceSequence:prior?.lastSourceSequence };
}

export const decimalPattern = /^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,10})?$/;
const scale = 10_000_000_000n;

export function atoms(value: unknown): bigint | undefined {
  if (typeof value !== "string" || !decimalPattern.test(value)) return undefined;
  const [whole, fraction = ""] = value.split(".");
  const result = BigInt(whole) * scale + BigInt(fraction.padEnd(10, "0"));
  return result > 0n ? result : undefined;
}

function decimal(value: bigint) {
  const fraction = String(value % scale).padStart(10, "0").replace(/0+$/, "");
  return fraction ? `${value / scale}.${fraction}` : String(value / scale);
}

export function sourceTime(input: unknown) {
  if (typeof input !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(input)) return undefined;
  const time = Date.parse(input);
  return Number.isFinite(time) && new Date(time).toISOString() === input ? time : undefined;
}

type Decision = {
  state: FeedState;
  reason: string;
  normalized?: { bid: string; ask: string };
  quote?: { bid: string; ask: string; validUntil: number };
};

export function price(policy: Policy, previous: FeedState, tick: Observation, now: number, generateQuote=true): Decision {
  const reject = (reason: string) => ({ state: unavailable(reason, previous), reason });
  const source = sourceTime(tick.sourceAt);
  if (source === undefined || !Number.isSafeInteger(tick.replayAt) || !Number.isSafeInteger(tick.receivedAt) ||
      tick.receivedAt > now || tick.replayAt > tick.receivedAt + policy.futureSkewMs ||
      (previous.epoch === tick.epoch && previous.lastSourceAt !== undefined &&
        (source<previous.lastSourceAt || (source===previous.lastSourceAt &&
          (!tick.sourceSequence || !previous.lastSourceSequence || tick.sourceSequence<=previous.lastSourceSequence))))) {
    return reject("invalid_timestamp");
  }
  const validUntil = Math.min(tick.replayAt, tick.receivedAt) + policy.maxAgeMs;
  if (validUntil <= now) return reject("stale_reference");
  const bid = atoms(tick.bid);
  const ask = atoms(tick.ask);
  if (bid === undefined || ask === undefined || ask < bid) return reject("invalid_bid_ask");
  const mid = bid + ask;
  if (previous.midpointSum) {
    const last = BigInt(previous.midpointSum);
    const delta = mid > last ? mid - last : last - mid;
    if (delta * 10000n > last * BigInt(policy.maxMoveBps)) return reject("abnormal_move");
  }

  const uninterrupted = previous.epoch === tick.epoch && (previous.validUntil ?? 0) > now;
  const count = uninterrupted ? Math.min(previous.count + 1, policy.recoveryTicks) : 1;
  const ready = count >= policy.recoveryTicks;
  const state: FeedState = {
    status: ready ? "available" : "recovering", reason: ready ? "validated" : "validation_in_progress",
    count, midpointSum: String(mid), epoch: tick.epoch, lastSourceAt: source, lastSourceSequence:tick.sourceSequence, validUntil,
  };
  const normalized={bid:decimal(bid),ask:decimal(ask)};
  if (!generateQuote) return {state,reason:state.reason,normalized};

  const step = atoms(policy.tick);
  if (!step) return reject("invalid_policy");
  let ticks=BigInt(policy.spreadTicks);
  if (policy.maxSpreadTicks!=null) {
    const referenceTicks=(ask-bid+step-1n)/step;
    const maximum=BigInt(policy.maxSpreadTicks);
    if (referenceTicks>ticks) ticks=referenceTicks>maximum ? maximum : referenceTicks;
  }
  if (policy.sessionSpreads!==undefined) {
    if (!Array.isArray(policy.sessionSpreads) || policy.sessionSpreads.length>100 || !Number.isSafeInteger(policy.maxSpreadTicks))
      return reject("invalid_policy");
    let end=0;
    for (const window of policy.sessionSpreads) {
      if (!window) return reject("invalid_policy");
      const from=sourceTime(window.from),to=sourceTime(window.to);
      if (from===undefined || to===undefined || to<=from || from<end ||
        !Number.isSafeInteger(window.addTicks) || window.addTicks<0) return reject("invalid_policy");
      end=to;
      if (source>=from && source<to) ticks+=BigInt(window.addTicks);
    }
    const ceiling=BigInt(policy.maxSpreadTicks!);
    if (ticks>ceiling) ticks=ceiling;
  }
  const width = step * ticks;
  if (width >= mid) return reject("invalid_broker_price");
  const brokerBid = ((mid - width) / (2n * step)) * step;
  const brokerAsk = brokerBid + width;
  if (!brokerBid || brokerAsk >= 1_000_000_000_000n * scale) return reject("invalid_broker_price");

  return {
    state, reason: state.reason, normalized,
    quote: ready ? { bid: decimal(brokerBid), ask: decimal(brokerAsk), validUntil } : undefined,
  };
}
