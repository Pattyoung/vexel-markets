import { DEMO_ACCOUNT, FIXTURE_QUOTES, type DemoCommand } from "@vexel/contracts";
import { createDemoExecutionService } from "../../apps/trading-terminal/lib/demo-service";

const quote = FIXTURE_QUOTES[0];
const command: DemoCommand = { key: "request-1", accountId: DEMO_ACCOUNT, instrument: quote.instrument, side: "Buy", quantity: "2000", quoteId: quote.id };

test("records exactly one execution for concurrent identical commands and preserves the quote", async () => {
  const service = createDemoExecutionService();
  const [original, retry] = await Promise.all([service.submit(command), service.submit(command)]);
  expect(original).toMatchObject({ status: "filled", price: quote.ask, quoteId: quote.id, effect: "opened" });
  expect(retry).toEqual(original);
  expect(await service.lookup(command.key)).toEqual(original);
  expect(service.snapshot().fills).toHaveLength(1);
  expect(await service.submit({ ...command, quantity: "3000" })).toMatchObject({ status: "rejected" });
});

test("rejects stale quotes, account mismatch and invalid decimal quantity without creating fills", async () => {
  const service = createDemoExecutionService();
  const stale = FIXTURE_QUOTES[1];
  const invalid = [
    { instrument: stale.instrument, quoteId: stale.id },
    { accountId: "OTHER" },
    { quantity: "1.5" },
  ];
  for (const [i, patch] of invalid.entries()) {
    expect(await service.submit({ ...command, ...patch, key: String(i) })).toMatchObject({ status: "rejected" });
  }
  expect(service.snapshot()).toEqual({ positions: [], fills: [] });
});

test("a full close uses the opposite side and prevents a second distinct close", async () => {
  const service = createDemoExecutionService();
  const open = await service.submit(command);
  if (open.status !== "filled") throw Error("Expected an opening fill");
  const close = { ...command, side: "Sell" as const, positionId: open.positionId };
  expect(await service.submit({ ...close, key: "close" })).toMatchObject({ status: "filled", price: quote.bid, effect: "closed" });
  expect(await service.submit({ ...close, key: "duplicate-close" })).toMatchObject({ status: "rejected" });
  expect(service.snapshot().positions[0].closed).toBe(true);
});
