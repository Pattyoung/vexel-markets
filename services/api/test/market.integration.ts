import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { WebSocket } from "ws";
import { createApp } from "../src/app";
import { hashPassword, staffTotp } from "../src/auth";
import { DealingBook, reconcileBook } from "../src/dealing/book";
import { Database } from "../src/database";
import { MarketStore } from "../src/market/store";
import { migrate } from "../src/migration-runner";

jest.setTimeout(60_000);
let app: INestApplication;
let db: Database;
let base: string;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  app = await createApp();
  db = app.get(Database);
  await migrate(db.pool);
  await app.listen(0, "127.0.0.1");
  base = await app.getUrl();
});
afterAll(async () => {
  for (const ws of sockets) ws.terminate();
  await app?.close();
});

async function call(path: string, token?: string, body?: unknown, key?: string) {
  const result = await fetch(base + "/v1" + path, {
    method: body ? "POST" : "GET",
    headers: { ...(key ? { "Idempotency-Key": key } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: result.status, body: await result.json() };
}

async function staff(role: string) {
  const email = `${randomUUID()}@example.test`;
  const password = "market-test-fixture";
  const secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  await db.pool.query("INSERT INTO vexel.users (id,email,display_name,password_hash,role,totp_secret) VALUES ($1,$2,'Fixture staff',$3,$4,$5)",
    [randomUUID(), email, await hashPassword(password), role, secret]);
  const login = await call("/auth/login", undefined, { email, password, otp: staffTotp(secret).generate() });
  expect(login.status).toBe(200);
  return login.body.token as string;
}

function stream(token: string, channel: string, accept: (message: any) => boolean) {
  const ws = new WebSocket(base.replace(/^http/, "ws") + "/v1/market/stream");
  sockets.push(ws);
  return new Promise<any>((resolve, reject) => {
    const timeout = setTimeout(() => { ws.terminate(); reject(new Error("Expected market update not delivered")); }, 15000);
    ws.on("open", () => ws.send(JSON.stringify({ token, channel })));
    ws.on("error", error => { clearTimeout(timeout); reject(error); });
    ws.on("message", raw => {
      const message = JSON.parse(raw.toString());
      if (!accept(message)) return;
      clearTimeout(timeout);
      ws.close();
      resolve(message);
    });
  });
}

test("publishes validated quotes, archives evidence and blocks stale and disconnected heads", async () => {
  const catalog = await staff("catalog");
  const ops = await staff("operations");
  const symbol = `TEST-${randomUUID().slice(0, 5).toUpperCase()}`;
  const instrument = await call("/admin/instruments", catalog, { symbol, name: "Test fixture", assetClass: "metals", baseCurrency: "XAU", quoteCurrency: "USD" });
  expect(instrument.status).toBe(201);
  const id = instrument.body.id as string;
  await db.pool.query("UPDATE vexel.instruments SET listed=true WHERE id=$1", [id]);
  const proposal = await call(`/admin/market/instruments/${id}/policies`, catalog,
    { providerSymbol: symbol, tick: "0.01", spreadTicks: 3, maxAgeMs: 6000, futureSkewMs: 0, maxMoveBps: 100, recoveryTicks: 2 });
  expect(proposal.status).toBe(201);
  expect((await call(`/admin/market/policies/${proposal.body.id}/approval`, catalog, { reason: "Test fixture" })).status).toBe(403);
  expect((await call(`/admin/market/policies/${proposal.body.id}/approval`, ops, { reason: "Test fixture" })).status).toBe(201);

  const market = app.get(MarketStore);
  const epoch = randomUUID();
  const start = Date.now();
  const ingest = async (n: number, offset = 0) => {
    const now = Date.now();
    return market.ingest({
    provider: "sourced-replay", symbol, dataset: "synthetic-test-fixture", epoch, raw: { n, bid: "100.04", ask: "100.06" },
    sourceAt: new Date(start + n).toISOString(), receivedAt: now, replayAt: now + offset,
    bid: "100.04", ask: "100.06",
    });
  };
  const quotes = stream(catalog, "quotes", message => message.instruments.some((entry: any) => entry.instrumentId === id && entry.status === "available"));
  await ingest(0);
  await ingest(1);
  const update = await quotes;
  const quote = update.instruments.find((entry: any) => entry.instrumentId === id).quote;
  expect(quote).toMatchObject({ bid: "100.03", ask: "100.06", policyId: proposal.body.id });
  expect(await db.transaction(client => market.lockUsableQuote(client, id, quote.id))).toBeDefined();
  const evidence = await call(`/admin/market/quotes/${quote.id}`, ops);
  expect(evidence.body.reference).toMatchObject({ raw: { n: 1, bid: "100.04", ask: "100.06" }, dataset: "synthetic-test-fixture" });
  expect((await call(`/market/${id}/history`, ops)).body.quotes).toHaveLength(1);

  const email = `${randomUUID()}@example.test`;
  const password = "order-fixture-password";
  const registered = await call("/onboarding/registrations", undefined, {
    email, password, displayName: "Order fixture", invitation: process.env.DEMO_INVITATION_CODE,
  });
  expect(registered.status).toBe(201);
  const session = await call("/auth/login", undefined, { email, password });
  const token = session.body.token;
  const account = (await call("/accounts", token, { currency: "USD" })).body.id;
  const path = `/accounts/${account}/orders`;
  const order = { instrumentId: id, quoteId: quote.id, type: "market", side: "buy", lots: "0.10", requestedPrice: "100.06" };
  const key = randomUUID();
  const [first, retry] = await Promise.all([call(path, token, order, key), call(path, token, { ...order, lots: "0.1" }, key)]);
  expect(first.status).toBe(201);
  expect(retry.body).toEqual(first.body);
  expect(first.body).toMatchObject({ reason: "execution_policy_unavailable", displayedPrice: "100.06", executionId: null });
  expect((await call(path, token, { ...order, lots: "0.2" }, key)).status).toBe(409);
  expect((await call(path, token, { ...order, quoteId: randomUUID() }, randomUUID())).body.reason).toBe("quote_unavailable");

  const failureKey = randomUUID();
  const original = db.transaction.bind(db);
  const fail = jest.spyOn(db, "transaction").mockImplementationOnce(fn => original(async client => {
    await fn(client);
    throw new Error("Injected failure before commit");
  }));
  try {
    expect((await call(path, token, order, failureKey)).status).toBe(500);
  } finally { fail.mockRestore(); }
  expect((await call(`/accounts/${account}/order-requests/${failureKey}`, token)).status).toBe(404);
  expect((await call(`/accounts/${account}/order-requests/${key}`, token)).body).toEqual(first.body);
  expect((await call(path, token)).body.decisions).toHaveLength(2);
  expect((await db.pool.query("SELECT count(*)::int AS count FROM vexel.audit_events WHERE target_id=$1", [first.body.orderId])).rows[0].count).toBe(1);

  // Explicit test-only execution allocations. The HTTP order endpoint above never fills.
  const book = app.get(DealingBook);
  const baseAllocation = {
    allocationNo: 1, version: 1, accountId: account, instrumentId: id,
    quoteId: quote.id, contractVersion: randomUUID(),
  };
  const long = { ...baseAllocation, executionId: randomUUID(), positionId: randomUUID(), deltaLots: "15", positionLots: "15" };
  const short = { ...baseAllocation, executionId: randomUUID(), positionId: randomUUID(), deltaLots: "-9", positionLots: "-9" };
  const record = (entry: typeof long) => db.transaction(client => book.record(client, entry));
  await Promise.all([record(long), record({ ...long, deltaLots: "15.00" }), record(short)]);
  expect((await call(`/accounts/${account}/risk`, token)).body).toMatchObject({ balance: "0", controls: "policy_unavailable", valuation: null });
  expect((await call("/admin/risk", token)).status).toBe(403);
  expect((await call(`/admin/risk?instrumentId=${id}`, ops)).body).toMatchObject({ controls: "policy_unavailable",
    capitalRelativeExposure: null, rows: [expect.objectContaining({ brokerNetLots: "-6", grossLots: "24" })] });
  const exposures = await call(`/admin/dealing/exposure?instrumentId=${id}`, ops);
  expect(exposures.body.rows).toEqual([expect.objectContaining({
    customerLongLots: "15", customerShortLots: "9", customerNetLots: "6", brokerNetLots: "-6", grossLots: "24",
  })]);
  expect(exposures.body.valuation).toEqual({ status: "policy_unavailable", realized: null, unrealized: null });
  const customerExposure = await call(`/admin/dealing/exposure?customerId=${registered.body.customerId}`, ops);
  expect(customerExposure.body.rows).toEqual([expect.objectContaining({ customerId: registered.body.customerId, brokerNetLots: "-6" })]);
  expect((await call("/admin/dealing/exposure", token)).status).toBe(403);
  await expect(record({ ...long, positionLots: "16" })).rejects.toThrow("conflicts");
  const close = { ...long, executionId: randomUUID(), version: 2, deltaLots: "-15", positionLots: "0" };
  await expect(record({ ...close, deltaLots: "-14" })).rejects.toThrow("prior position version");
  await record(close);
  const history = await call(`/admin/dealing/instruments/${id}/history`, ops);
  expect(history.body.rows).toHaveLength(3);
  expect(history.body.rows).toContainEqual(expect.objectContaining({ executionId: close.executionId, brokerDeltaLots: "15", positionLots: "0" }));
  await expect(db.pool.query("UPDATE vexel.dealing_allocations SET delta_lots=12 WHERE execution_id=$1", [long.executionId])).rejects.toMatchObject({ code: "23514" });
  expect(reconcileBook([long, short, close], [long, short, close], [short]).reconciled).toBe(true);
  expect(reconcileBook([long, close], [long, short, close], [short])).toMatchObject({ reconciled: false, allocationBreaks: [{ count: -1 }], positionBreaks: [{ count: -1 }] });

  const incident = stream(ops, "monitor", message => message.incidents.some((entry: any) => entry.instrument_id === id && entry.reason === "stale_reference"));
  await ingest(2, -6200);
  await incident;
  expect(await db.transaction(client => market.lockUsableQuote(client, id, quote.id))).toBeUndefined();
  await ingest(3);
  expect((await market.snapshot()).find(row => row.instrumentId === id)).toMatchObject({ status: "recovering", quote: null });
  await ingest(4);
  expect((await market.snapshot()).find(row => row.instrumentId === id).status).toBe("available");
  // Let the active quote expire with no new messages.
  await new Promise(resolve => setTimeout(resolve, 6050));
  expect((await market.snapshot()).find(row => row.instrumentId === id)).toMatchObject({ status: "unavailable", quote: null });
  await market.guard("sourced-replay");
  expect((await market.admin()).incidents).toContainEqual(expect.objectContaining({ instrument_id: id, reason: "stale_feed" }));
  await market.guard("sourced-replay", "feed_disconnected");
  expect((await market.snapshot()).find(row => row.instrumentId === id)).toMatchObject({ status: "unavailable", quote: null });
});
