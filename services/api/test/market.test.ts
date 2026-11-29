import { randomUUID } from "node:crypto";
import { ConnectionManager } from "../src/market/connection";
import { price, unavailable } from "../src/market/pricing";
import type { Delivery } from "../src/market/provider";

const time = Date.parse("2025-01-01T00:00:00.000Z");
const epoch = randomUUID();
const policy = { tick: "0.01", spreadTicks: 3, maxAgeMs: 1000, futureSkewMs: 50, maxMoveBps: 100, recoveryTicks: 2 };
const tick = (delta: number, patch: Partial<Delivery> = {}): Delivery => ({
  bid: "100.04", ask: "100.06", sourceAt: new Date(time + delta).toISOString(), replayAt: time + delta, receivedAt: time + delta,
  epoch, symbol: "FIXTURE", provider: "test-feed", dataset: "synthetic-test-fixture", raw: {}, ...patch,
});

test("prices a new bid and ask on the tick grid only after validated recovery", () => {
  const first = price(policy, unavailable("feed_starting"), tick(0), time);
  expect(first.state.status).toBe("recovering");
  expect(first.quote).toBeUndefined();
  const second = price(policy, first.state, tick(1), time + 1);
  expect(second.quote).toEqual({ bid: "100.03", ask: "100.06", validUntil: time + 1001 });
  expect(second.normalized).toEqual({ bid: "100.04", ask: "100.06" });
  expect(second.state.status).toBe("available");
});

test("bounds the reference spread by the approved floor and cap", () => {
  const variable={...policy,maxSpreadTicks:6};
  const first=price(variable,unavailable("startup"),tick(0),time);
  const widened=price(variable,first.state,tick(1,{bid:"100.01",ask:"100.09"}),time+1);
  expect(widened.quote).toMatchObject({bid:"100.02",ask:"100.08"});
  expect(price(variable,widened.state,tick(2),time+2).quote).toMatchObject({bid:"100.03",ask:"100.06"});
});

test.each([
  [{ bid: "101" }, "invalid_bid_ask"],
  [{ ask: "1e2" }, "invalid_bid_ask"],
  [{ sourceAt: "2025-02-30T00:00:00.001Z" }, "invalid_timestamp"],
  [{ replayAt: time + 100 }, "invalid_timestamp"],
  [{ bid: "110.04", ask: "110.06" }, "abnormal_move"],
  [{ replayAt: time - 1000 }, "stale_reference"],
] as const)("blocks the feed for %j", (patch, reason) => {
  const prior = price(policy, unavailable("startup"), tick(0), time).state;
  const result = price(policy, prior, tick(1, patch), time + 1);
  expect(result.state).toMatchObject({ status: "unavailable", reason });
  expect(result.quote).toBeUndefined();
});

test("disconnect invalidates immediately and a new epoch must validate again", async () => {
  const nextEpoch = randomUUID();
  let state = unavailable("startup");
  let error = false;
  const provider = {
    id: "test-feed",
    connect: jest.fn(async () => {}),
    read: jest.fn(async () => {
      if (error) throw new Error("Disconnected");
      return undefined as Delivery | undefined;
    }),
    close: jest.fn(async () => {}),
  };
  const manager = new ConnectionManager(provider, {
    guard: async (_provider, reason) => { if (reason) state = unavailable(reason, state); },
    ingest: async record => { state = price(policy, state, record, record.receivedAt).state; },
  });
  provider.read.mockResolvedValueOnce(tick(0)).mockResolvedValueOnce(tick(1));
  await manager.cycle(time);
  expect(state.status).toBe("available");
  error = true;
  await manager.cycle(time + 2);
  expect(state).toMatchObject({ status: "unavailable", reason: "feed_disconnected" });
  await manager.cycle(time + 1001);
  expect(provider.connect).toHaveBeenCalledTimes(1);
  error = false;
  provider.read.mockResolvedValueOnce(tick(1002, { epoch: nextEpoch }));
  await manager.cycle(time + 1002);
  expect(state.status).toBe("recovering");
  provider.read.mockResolvedValueOnce(tick(1003, { epoch: nextEpoch }));
  await manager.cycle(time + 1003);
  expect(state.status).toBe("available");
});
test("retains a source delivery until its ingestion transaction succeeds",async()=>{
  const delivery={...tick(1),provider:"sourced-replay",dataset:"test",symbol:"TEST"};
  const provider={id:"sourced-replay",connect:jest.fn(),close:jest.fn(),read:jest.fn()
    .mockResolvedValueOnce(delivery).mockResolvedValue(undefined)};
  const ingest=jest.fn().mockRejectedValueOnce(new Error("storage unavailable")).mockResolvedValue(undefined);
  const manager=new ConnectionManager(provider,{guard:jest.fn(),ingest});
  await expect(manager.cycle(time)).rejects.toThrow("storage unavailable");
  expect(provider.read).toHaveBeenCalledTimes(1);
  await manager.cycle(time+1);
  expect(ingest.mock.calls).toEqual([[delivery],[delivery]]);
  expect(provider.read).toHaveBeenCalledTimes(2);
});
