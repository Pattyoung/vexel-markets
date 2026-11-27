import { DEMO_ACCOUNT, FIXTURE_QUOTES, type DemoCommand, type DemoOrderOutcome, type Side } from "@vexel/contracts";

export type DemoPosition = { id: string; instrument: string; side: Side; quantity: string; price: string; closed: boolean };
type Filled = Extract<DemoOrderOutcome, { status: "filled" }>;

export interface DemoExecutionService {
  submit(command: DemoCommand): Promise<DemoOrderOutcome>;
  lookup(key: string): Promise<DemoOrderOutcome | undefined>;
  snapshot(): { positions: DemoPosition[]; fills: Filled[] };
}

// Isolated browser test fixture. Only the mock can issue execution IDs.
export function createDemoExecutionService(wait: () => Promise<void> = () => Promise.resolve()): DemoExecutionService {
  const receipts = new Map<string, { fingerprint: string; outcome: DemoOrderOutcome }>();
  const positions = new Map<string, DemoPosition>();
  const fills: Filled[] = [];

  function evaluate(command: DemoCommand): DemoOrderOutcome {
    const reject = (reason: string): DemoOrderOutcome => ({ status: "rejected", reason });
    if (command.accountId !== DEMO_ACCOUNT) return reject("Demo account unavailable.");
    if (!/^[1-9][0-9]{0,11}$/.test(command.quantity)) return reject("Enter a positive whole number of base units.");
    if (command.side !== "Buy" && command.side !== "Sell") return reject("Select a supported side.");
    const quote = FIXTURE_QUOTES.find(candidate => candidate.instrument === command.instrument && candidate.id === command.quoteId);
    if (!quote || quote.state !== "available") return reject("This fixture quote is unavailable for orders.");

    const position = command.positionId ? positions.get(command.positionId) : undefined;
    if (command.positionId && (!position || position.closed || position.instrument !== command.instrument || position.quantity !== command.quantity || position.side === command.side)) {
      return reject("This position cannot be closed using the submitted details.");
    }

    const sequence = fills.length + 1;
    const price = command.side === "Buy" ? quote.ask : quote.bid;
    const positionId = position?.id ?? `DEMO-P-${sequence}`;
    positions.set(positionId, position ? { ...position, closed: true } : { id: positionId, instrument: command.instrument, side: command.side, quantity: command.quantity, price, closed: false });
    const outcome: Filled = {
      status: "filled", orderId: `DEMO-O-${sequence}`, executionId: `DEMO-E-${sequence}`,
      quoteId: quote.id, instrument: quote.instrument, side: command.side, quantity: command.quantity, price,
      positionId, effect: position ? "closed" : "opened",
    };
    fills.push(outcome);
    return outcome;
  }

  return {
    async submit(command) {
      await wait();
      const fingerprint = JSON.stringify([command.accountId, command.instrument, command.side, command.quantity, command.quoteId, command.positionId]);
      const receipt = receipts.get(command.key);
      if (receipt) return receipt.fingerprint === fingerprint ? receipt.outcome : { status: "rejected", reason: "This request key is already in use." };
      const outcome = evaluate(command);
      receipts.set(command.key, { fingerprint, outcome });
      return outcome;
    },
    async lookup(key) { return receipts.get(key)?.outcome; },
    snapshot() { return { positions: [...positions.values()], fills: [...fills] }; },
  };
}
