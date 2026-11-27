export type Side = "Buy" | "Sell";
export type DemoCommand = {
  accountId: string;
  instrument: string;
  side: Side;
  quantity: string;
  quoteId: string;
  key: string;
  positionId?: string;
};
export type DemoOrderOutcome =
  | { status: "filled"; orderId: string; executionId: string; quoteId: string; instrument: string; side: Side; price: string; quantity: string; positionId: string; effect: "opened" | "closed" }
  | { status: "rejected"; reason: string };

export const DEMO_ACCOUNT = "DM-1042";
export const FIXTURE_QUOTES = [
  { instrument: "EUR/USD", bid: "1.08419", ask: "1.08423", id: "FIXTURE-EURUSD-01", state: "available", change: "+0.18%" },
  { instrument: "GBP/USD", bid: "1.27104", ask: "1.27110", id: "FIXTURE-GBPUSD-01", state: "stale", change: "−0.12%" },
  { instrument: "USD/JPY", bid: "153.427", ask: "153.435", id: "FIXTURE-USDJPY-01", state: "display only", change: "+0.24%" },
] as const;
