import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { WebSocket } from "ws";
import { createApp } from "../src/app";
import { hashPassword, staffTotp } from "../src/auth";
import { DealingBook, reconcileBook } from "../src/dealing/book";
import { Database } from "../src/database";
import { FxIngestion } from "../src/finance-controller";
import { PaymentEvidenceService, type VerifiedPayment } from "../src/entity-accounting";
import { convert, financeVersion } from "../src/fx";
import { GovernedExecution } from "../src/execution/governed";
import { TradeAutomation } from "../src/execution/automation";
import { MarketStore } from "../src/market/store";
import { migrate } from "../src/migration-runner";

jest.setTimeout(180_000);
let app: INestApplication;
let db: Database;
let base: string;
let executionFixture = false;
const contractVersion = randomUUID();
const policyVersion = randomUUID();
const entitlementVersion = randomUUID();
const sockets: WebSocket[] = [];

beforeAll(async () => {
  app = await createApp({
    async evaluate(client, request, position) {
      if (!executionFixture) return new GovernedExecution().evaluate(client,request,position);
      const { rows: [state] } = await client.query(`
        SELECT b.balance::numeric-t.used_margin >= 50 AS has_margin
        FROM vexel.account_balances b JOIN vexel.trade_account_totals t USING (account_id) WHERE b.account_id=$1`,
      [request.account]);
      if (!position && (!state.has_margin || request.lots !== "0.1")) return "risk_rejected";
      // Fixture policy only: size is 100 units per lot, entry is the replay ask.
      const { rows: [economics] } = await client.query(`
        SELECT abs(CASE WHEN $1::numeric=0 THEN $2::numeric ELSE abs($1::numeric)-$2::numeric END)*500 AS margin,
          round(CASE WHEN $1::numeric=0 THEN 0 ELSE ($3::numeric-100.06)*$2::numeric*100 END,2) AS pnl`,
      [position?.remaining_lots ?? "0", request.lots, request.price]);
      return {
        contractVersion, policyVersion, entitlementVersion,
        remainingMargin: economics.margin,
        realizedPnl: economics.pnl,
        postings: position ? {
          customer: { debit: "virtual_liability", credit: "fixture_trade_offset" },
          broker: { debit: "fixture_trade_offset", credit: "fixture_dealing_pnl" },
        } : undefined,
      };
    },
  });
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

  let market = app.get(MarketStore);
  const epoch = randomUUID();
  const start = Date.now();
  const ingest = async (n: number, offset = 0, moved=false) => {
    const now = Date.now();
    const referenceBid = moved ? "100.19" : n>=7 ? "100.14" : "100.04";
    const referenceAsk = moved ? "100.21" : n>=7 ? "100.16" : "100.06";
    return market.ingest({
    provider: "sourced-replay", symbol, dataset: "synthetic-test-fixture", epoch, raw: { n, bid: referenceBid, ask: referenceAsk },
    sourceAt: new Date(start + n*10).toISOString(), receivedAt: now, replayAt: now + offset,
    bid: referenceBid, ask: referenceAsk,
    });
  };
  const quotes = stream(catalog, "quotes", message => message.instruments.some((entry: any) => entry.instrumentId === id && entry.status === "available"));
  await ingest(0);
  await ingest(1);
  const update = await quotes;
  expect(update).toMatchObject({executionEnvironment:"demo"});
  expect(update).not.toHaveProperty("mode");
  const quote = update.instruments.find((entry: any) => entry.instrumentId === id).quote;
  expect(quote).toMatchObject({ bid: "100.03", ask: "100.06", policyId: proposal.body.id, priceOrigin:"historical_replay" });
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

  await ingest(5);
  await ingest(6);
  const fresh = (await market.snapshot()).find(row => row.instrumentId === id)?.quote;
  expect(fresh).toBeTruthy();
  const funded = await call(`/accounts/${account}/deposits`, token, { currency: "USD", amount: "50" }, randomUUID());
  expect(funded.status).toBe(201);
  executionFixture = true;
  const open = { ...order, quoteId: fresh!.id };
  const filledKey = randomUUID();
  const bookFailure = jest.spyOn(book, "record").mockRejectedValueOnce(new Error("Injected dealing failure"));
  try {
    expect((await call(path, token, open, filledKey)).status).toBe(500);
  } finally { bookFailure.mockRestore(); }
  expect((await call(`/accounts/${account}/order-requests/${filledKey}`, token)).status).toBe(404);
  expect((await call(path, token, { ...open, requestedPrice: "100.05" }, randomUUID())).body.reason)
    .toBe("requested_price_unavailable");

  const competingKey = randomUUID();
  const [fill, same, competing] = await Promise.all([
    call(path, token, open, filledKey), call(path, token, open, filledKey),
    call(path, token, open, competingKey),
  ]);
  const accepted = [fill, competing].find(response => response.body.status === "filled")!;
  const declined = [fill, competing].find(response => response.body.reason === "risk_rejected")!;
  expect(fill.body).toEqual(same.body);
  expect(accepted.body).toMatchObject({ status: "filled", executedPrice: "100.06", quoteId: fresh!.id });
  const acceptedKey = accepted === fill ? filledKey : competingKey;
  expect((await call(path, token, open, acceptedKey)).body).toEqual(accepted.body);
  expect(accepted.body.executionId).toEqual(expect.any(String));
  expect(declined.body.executionId).toBeNull();
  const positionId = accepted.body.positionId;
  const positionsPath = `/accounts/${account}/positions`;
  expect((await call(positionsPath, token)).body.positions).toContainEqual(expect.objectContaining({
    positionId, side: "buy", entryPrice: "100.06",
  }));
  const { rows: [openState] } = await db.pool.query(
    "SELECT trim_scale(used_margin)::text AS margin FROM vexel.trade_account_totals WHERE account_id=$1", [account]);
  expect(openState.margin).toBe("50");
  const sell = { ...open, positionId, side: "sell", requestedPrice: "100.03" };
  const partial = await call(path, token, { ...sell, lots: "0.04" }, randomUUID());
  expect(partial.body).toMatchObject({ status: "filled", positionId, executedPrice: "100.03" });
  expect((await call(positionsPath, token)).body.positions).toContainEqual(expect.objectContaining({positionId,lots:"0.06"}));
  const closed = await call(path, token, { ...sell, lots: "0.06" }, randomUUID());
  expect(closed.body).toMatchObject({ status: "filled", positionId, executedPrice: "100.03" });
  expect((await call(positionsPath, token)).body.positions).toEqual([]);
  const { rows: [totals] } = await db.pool.query(`
    SELECT b.balance::text,t.realized_pnl::text,trim_scale(t.used_margin)::text AS used_margin
    FROM vexel.account_balances b JOIN vexel.trade_account_totals t USING (account_id) WHERE account_id=$1`, [account]);
  expect(totals).toMatchObject({ balance: "49.70", realized_pnl: "-0.30", used_margin: "0" });
  const { rows: [bundle] } = await db.pool.query(`
    SELECT count(DISTINCT f.id)::int AS fills,count(DISTINCT a.execution_id)::int AS allocations,
      count(DISTINCT e.event_id)::int AS outbox,count(j.book)::int AS journals
    FROM vexel.execution_fills f JOIN vexel.dealing_allocations a ON a.execution_id=f.id
    JOIN vexel.execution_outbox e ON e.event_id=f.id LEFT JOIN vexel.trade_journals j ON j.execution_id=f.id
    WHERE f.position_id=$1`, [positionId]);
  expect(bundle).toEqual({ fills: 3, allocations: 3, outbox: 3, journals: 4 });
  expect((await db.pool.query("SELECT position_lots::numeric=0 AS flat FROM vexel.dealing_positions WHERE position_id=$1",
    [positionId])).rows[0].flat).toBe(true);
  executionFixture = false;
  const finance = await staff("finance");
  const startAt = new Date(Date.now()-1000).toISOString();
  const endAt = new Date(Date.now()+180000).toISOString();
  const sessionWindow = { sessionFrom: startAt,sessionTo: endAt };
  const feed = { provider:"sourced-replay",feed:"synthetic-test-fixture",...sessionWindow };
  const authorityPath = "/admin/trading-authority";
  const propose = async (kind: string,terms: object,from=startAt,to=endAt) => {
    const response = await call(`${authorityPath}/instruments/${id}`,catalog,
      { kind,terms,effectiveFrom:from,effectiveTo:to });
    expect(response.status).toBe(201);
    return response.body.id;
  };
  const transition = (version: string,action: string,who: string) =>
    call(`${authorityPath}/versions/${version}/${action}`,who,{ reason:"Integration fixture authority" });
  const spec = await propose("specification",{ ...feed,method:"linear",profitCurrency:"USD",
    contractSize:"100",minLots:"0.01",maxLots:"1",lotStep:"0.01",tickSize:"0.01",pricePrecision:2,
    feeTreatment:"none",financingTreatment:"none" });
  expect((await transition(spec,"activate",ops)).status).toBe(409);
  expect((await call(path,token,open,randomUUID())).body.reason).toBe("execution_policy_unavailable");
  const entitlement = await propose("entitlement",{ ...feed,permission:"demo_execution",redistribution:true,maxAgeMs:6000 });
  const execution = await propose("execution",{ model:"instant",marketOrders:true,exactPrice:true,requote:true,requoteMs:5000,
    automation:"executable_side_v1",automationMaxAdverse:"0.01",
    settlementRounding:"half_away_from_zero",customerOffset:"fixture_trade_offset",
    brokerSettlement:"fixture_trade_offset",brokerPnl:"fixture_dealing_pnl" });
  const risk = await propose("risk",{ fixedMarginPerLot:"100",maxAccountLots:"1",maxGrossLots:"20" });
  for (const version of [spec,entitlement,execution,risk]) {
    expect((await transition(version,"review",catalog)).status).toBe(403);
    expect((await transition(version,"review",finance)).status).toBe(201);
    expect((await transition(version,"activate",ops)).status).toBe(201);
  }
  await ingest(7);
  const replacement = (await market.snapshot()).find(row=>row.instrumentId===id)?.quote;
  expect(replacement).toMatchObject({ ask:"100.16",bid:"100.13",executionEligible:true });
  const requoteKey = randomUUID();
  const offered = await call(path,token,open,requoteKey);
  expect(offered.body).toMatchObject({ executionId:null,requote:{ price:"100.16",quoteId:replacement.id } });
  expect((await call(path,token,open,requoteKey)).body).toEqual(offered.body);
  const acceptancePath = `/accounts/${account}/requotes/${offered.body.requote.id}/accept`;
  const acceptanceKey = randomUUID();
  const committed = await call(acceptancePath,token,{},acceptanceKey);
  expect(committed.body).toMatchObject({ status:"filled",executedPrice:"100.16",contractVersion:spec,
    entitlementVersion:entitlement,executionPolicyVersion:execution,riskPolicyVersion:risk });
  expect((await call(acceptancePath,token,{},acceptanceKey)).body).toEqual(committed.body);
  expect((await call(acceptancePath,token,{},randomUUID())).status).toBe(409);
  const shortFill = await call(path,token,{...open,side:"sell",quoteId:replacement.id,requestedPrice:"100.13"},randomUUID());
  expect(shortFill.body).toMatchObject({status:"filled",executedPrice:"100.13"});
  const valuationPath = `/accounts/${account}/valuation`;
  expect((await call(valuationPath,token)).body).toMatchObject({ balance:"49.7",usedMargin:"20",
    valuation:{ unrealizedPnl:"-0.6",equity:"49.1",freeMargin:"29.1",
      exposure:[{instrument:id,netLots:"0",grossLots:"0.2"}] } });
  const automationPath=`/accounts/${account}/automation`;
  const terms={instrumentId:id,kind:"limit",side:"buy",lots:"0.01",limit:"99.00"};
  const pendingKey=randomUUID();
  const pending=await call(automationPath,token,terms,pendingKey);
  expect(pending.body).toMatchObject({status:"working"});
  expect((await call(automationPath,token,terms,pendingKey)).body).toEqual(pending.body);
  const amendment=await call(automationPath+"/"+pending.body.id+"/amend",token,
    {...terms,limit:"99.50",revision:pending.body.sequence},randomUUID());
  expect(amendment.body).toMatchObject({reason:"amended"});
  expect((await call(automationPath+"/"+pending.body.id+"/cancel",token,{revision:amendment.body.sequence},randomUUID())).body)
    .toMatchObject({status:"cancelled"});
  const armed=await call(automationPath,token,{...terms,kind:"stop_limit",trigger:"100.15",limit:"100.15"},randomUUID());
  const automation=app.get(TradeAutomation);
  await Promise.all([automation.activate(armed.body.id),automation.activate(armed.body.id)]);
  expect((await call(automationPath,token)).body.instructions).toContainEqual(expect.objectContaining({id:armed.body.id,status:"armed"}));
  const automationAccount=(await call("/accounts",token,{currency:"USD"})).body.id;
  await call(`/accounts/${automationAccount}/deposits`,token,{currency:"USD",amount:"10"},randomUUID());
  const automaticPath=`/accounts/${automationAccount}/automation`;
  const autoOrder=await call(automaticPath,token,{...terms,limit:"100.16"},randomUUID());
  await ingest(7.1);
  await Promise.all([automation.run(),automation.run()]);
  for (let attempt=0;attempt<20;attempt++) {
    const status=(await call(automaticPath,token)).body.instructions.find((entry:{id:string})=>entry.id===autoOrder.body.id)?.status;
    if (status==="filled") break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  expect((await call(automaticPath,token)).body.instructions).toContainEqual(expect.objectContaining({id:autoOrder.body.id,status:"filled"}));
  expect((await db.pool.query(`SELECT count(*)::int AS count FROM vexel.order_decisions WHERE request_key=$1`,
    ["instruction:"+autoOrder.body.id])).rows[0].count).toBe(1);
  expect((await db.pool.query(`SELECT r.outcome FROM vexel.execution_event_receipts r
    JOIN vexel.execution_events e USING(stream,subject,sequence)
    JOIN vexel.execution_fills f ON f.quote_id=e.source_id
    JOIN vexel.order_decisions o ON o.id=f.order_id
    WHERE r.target=$1 AND o.request_key=$2`,[autoOrder.body.id,"instruction:"+autoOrder.body.id])).rows)
    .toEqual([{outcome:"limit_crossed"}]);
  const second = await call(path,token,open,randomUUID());
  const expiredId = second.body.requote.id;
  const withdrawn = await call(`/accounts/${account}/withdrawals`,token,{ currency:"USD",amount:"1" },randomUUID());
  expect(withdrawn.status).toBe(409);
  const reject = await call(path,token,open,randomUUID());
  expect((await call(`/accounts/${account}/requotes/${reject.body.requote.id}/reject`,token,{})).body.status).toBe("rejected");
  expect((await call(`/accounts/${account}/requotes/${reject.body.requote.id}/accept`,token,{},randomUUID())).status).toBe(409);

  const offersPath = `/accounts/${account}/requotes`;
  const delay = Math.max(0,Date.parse(second.body.requote.expiresAt)-Date.now()+30);
  await new Promise(resolve=>setTimeout(resolve,delay));
  expect((await call(offersPath,token)).body.offers).toContainEqual(expect.objectContaining({id:expiredId,status:"expired"}));
  expect((await call(`${offersPath}/${expiredId}/accept`,token,{},randomUUID())).status).toBe(409);
  await market.guard("sourced-replay","feed_disconnected");
  expect((await call(valuationPath,token)).body.valuation).toBeNull();

  const successor = await propose("specification",{ ...feed,method:"linear",profitCurrency:"USD",
    contractSize:"200",minLots:"0.01",maxLots:"1",lotStep:"0.01",tickSize:"0.01",pricePrecision:2,
    feeTreatment:"none",financingTreatment:"none" });
  expect((await transition(successor,"review",finance)).status).toBe(201);
  expect((await transition(successor,"activate",ops)).status).toBe(409);
  expect((await transition(spec,"retire",ops)).status).toBe(201);
  expect((await transition(successor,"activate",ops)).status).toBe(201);
  await ingest(8);
  await ingest(9);
  const afterExpiry = (await market.snapshot()).find(row=>row.instrumentId===id)?.quote;
  expect(afterExpiry).toMatchObject({ executionEligible:true });
  const reduction = await call(path,token,{...open,side:"sell",quoteId:afterExpiry.id,
    requestedPrice:"100.13",positionId:committed.body.positionId,lots:"0.04"},randomUUID());
  expect(reduction.body).toMatchObject({status:"filled",contractVersion:spec});
  const {rows:[settled]} = await db.pool.query(`SELECT f.realized_pnl::text,count(j.book)::int AS journals
    FROM vexel.execution_fills f JOIN vexel.trade_journals j ON j.execution_id=f.id AND j.amount=abs(f.realized_pnl)
    WHERE f.id=$1 GROUP BY f.id`,[reduction.body.executionId]);
  expect(settled).toEqual({realized_pnl:"-0.12",journals:2});
  expect((await transition(entitlement,"retire",ops)).status).toBe(201);
  expect((await call(valuationPath,token)).body).toMatchObject({valuation:null,reason:"governed_mark_unavailable"});
  expect((await call(path,token,{...open,quoteId:afterExpiry.id,requestedPrice:"100.16"},randomUUID())).body.reason)
    .toBe("execution_policy_unavailable");
  expect((await db.pool.query("SELECT contract_version,risk_version_id FROM vexel.execution_fills WHERE id=$1",
    [committed.body.executionId])).rows[0]).toEqual({contract_version:spec,risk_version_id:risk});
  const financePath="/admin/finance-authority";
  const setupFinance=async (kind:string,scope:string,terms:object)=>{
    const version=await call(financePath+"/versions",catalog,{kind,scope,terms,startsAt:startAt,endsAt:endAt});
    expect(version.status).toBe(201);
    const path=financePath+"/versions/"+version.body.id;
    expect((await call(path+"/review",finance,{reason:"Explicit test fixture review"})).status).toBe(201);
    expect((await call(path+"/activate",ops,{reason:"Explicit test fixture activation"})).status).toBe(201);
    return version.body.id;
  };
  for (const [code,precision] of [["JPY",0],["EUR",2],["USD",2]] as const) {
    await setupFinance("currency",code,{accountingPrecision:precision,currencyPrecision:precision,minorUnits:precision,rounding:"half_even",virtualFunding:true});
  }
  const rateTerms={permission:"accounting_fx"};
  const primary=await setupFinance("entitlement","test-primary",{...rateTerms,provider:"test-primary"});
  const secondary=await setupFinance("entitlement","test-secondary",{...rateTerms,provider:"test-secondary"});
  const fc=await setupFinance("conversion","JPY",{functionalCurrency:"USD",profitCode:"dealing_pnl",clearingCode:"fx_clearing",
    functionalCode:"functional_pnl",roundingCode:"fx_rounding",sideMethod:"liquidation",
    providers:["test-primary","test-secondary"],maxAgeMs:30000,weekend:"fresh_only",via:"USD"});
  const fx=app.get(FxIngestion);
  const now=Date.now();
  const jpyObservation={provider:"test-secondary",sourceId:"usd-jpy",base:"USD",quote:"JPY",bid:"150",ask:"151",
    observedAt:new Date(now-10),effectiveAt:new Date(now-10),quality:"verified" as const};
  await db.transaction(async client=>{
    await fx.observe(client,primary,{provider:"test-primary",sourceId:"stale-eur",base:"EUR",quote:"USD",bid:"2",ask:"3",
      observedAt:new Date(now-40000),effectiveAt:new Date(now-40000),quality:"verified"});
    await fx.observe(client,secondary,{...jpyObservation,sourceId:"eur-usd",base:"EUR",quote:"USD",bid:"1.1",ask:"1.2"});
    const jpyId=await fx.observe(client,secondary,jpyObservation);
    expect(await fx.observe(client,secondary,jpyObservation)).toBe(jpyId);
  });
  await db.transaction(async client=>{
    const policy=await financeVersion(client,"conversion","JPY");
    const {rows:[cutoff]}=await client.query("SELECT clock_timestamp() AS now");
    expect(await convert(client,policy,"EUR","JPY","-0.3",cutoff.now)).toMatchObject({amount:"-54",
      factors:[{provider:"test-secondary",side:"ask",inverse:false},{side:"ask",inverse:false}]});
    expect(await convert(client,policy,"JPY","USD","151",cutoff.now)).toMatchObject({amount:"1.00",
      factors:[{side:"ask",inverse:true}]});
    expect(await convert(client,policy,"GBP","JPY","1",cutoff.now)).toBeUndefined();
    expect(await convert(client,{...policy,terms:{...policy.terms,weekend:"closed"}},
      "EUR","JPY","1",new Date("2026-11-29T12:00:00Z"))).toBeUndefined();
  });
  const fxAccount=await call("/accounts",token,{currency:"JPY"});
  expect(fxAccount.status).toBe(201);
  const fxPath=`/accounts/${fxAccount.body.id}`;
  expect((await call(fxPath+"/deposits",token,{currency:"JPY",amount:"1.5"},randomUUID())).status).toBe(400);
  expect((await call(fxPath+"/deposits",token,{currency:"JPY",amount:"50000"},randomUUID())).status).toBe(201);
  const euro=await propose("specification",{...feed,method:"linear",profitCurrency:"EUR",contractSize:"100",
    minLots:"0.01",maxLots:"1",lotStep:"0.01",tickSize:"0.01",pricePrecision:2,feeTreatment:"none",financingTreatment:"none"});
  const rights=await propose("entitlement",{...feed,permission:"demo_execution",redistribution:true,maxAgeMs:6000});
  const japanRisk=await propose("risk",{fixedMarginPerLot:"1000",maxAccountLots:"1",maxGrossLots:"20",marginCurrency:"JPY"});
  expect((await transition(successor,"retire",ops)).status).toBe(201);
  expect((await transition(risk,"retire",ops)).status).toBe(201);
  for (const version of [euro,rights,japanRisk]) {
    expect((await transition(version,"review",finance)).status).toBe(201);
    expect((await transition(version,"activate",ops)).status).toBe(201);
  }
  await ingest(10);
  const fxQuote=(await market.snapshot()).find(row=>row.instrumentId===id)?.quote;
  const fxOpen=await call(fxPath+"/orders",token,{...open,quoteId:fxQuote.id,requestedPrice:"100.16"},randomUUID());
  expect(fxOpen.body).toMatchObject({status:"filled",contractVersion:euro});
  expect((await call(fxPath+"/valuation",token)).body).toMatchObject({currency:"JPY",balance:"50000",
    valuation:{unrealizedPnl:"-54",equity:"49946"}});
  const settlementKey=randomUUID();
  const closeFx={...open,quoteId:fxQuote.id,positionId:fxOpen.body.positionId,side:"sell",requestedPrice:"100.13"};
  const [fxClose,fxRetry]=await Promise.all([call(fxPath+"/orders",token,closeFx,settlementKey),
    call(fxPath+"/orders",token,closeFx,settlementKey)]);
  expect(fxClose.body).toMatchObject({status:"filled"});
  expect(fxClose.body).toEqual(fxRetry.body);
  const {rows:[settledFx]}=await db.pool.query(`SELECT policy_id,original_profit::text,account_profit::text,functional_profit::text
    FROM vexel.fx_settlements WHERE execution_id=$1`,[fxClose.body.executionId]);
  expect(settledFx).toEqual({policy_id:fc,original_profit:"-0.30",account_profit:"-54",functional_profit:"-0.36"});
  expect((await call(fxPath+"/valuation",token)).body).toMatchObject({balance:"49946",realizedPnl:"-54",usedMargin:"0"});
  const freshAt=new Date();
  await db.transaction(client=>fx.observe(client,secondary,{...jpyObservation,sourceId:"updated-usd-jpy",ask:"155",
    observedAt:freshAt,effectiveAt:freshAt}));
  const {rows:[correctionClock]}=await db.pool.query("SELECT date_trunc('milliseconds',clock_timestamp())+interval '1 millisecond' AS at");
  const correction=await setupFinance("correction",fxClose.body.executionId,{policyId:fc,cutoff:correctionClock.at.toISOString()});
  await expect(db.transaction(client=>client.query(`INSERT INTO vexel.fx_corrections
    (id,execution_id,account_profit,original_profit,functional_profit,evidence)
    VALUES ($1,$2,-56,-0.3,-0.36,'{}')`,[correction,fxClose.body.executionId]))).rejects.toMatchObject({code:"23514"});
  const correctionPath=`${financePath}/versions/${correction}/post-correction`;
  expect((await call(correctionPath,ops,{})).body).toMatchObject({status:"posted"});
  expect((await call(correctionPath,ops,{})).body).toMatchObject({status:"posted"});
  const {rows:[restated]}=await db.pool.query(`SELECT c.account_profit::text AS replacement,s.account_profit::text AS original,
    (SELECT count(*)::int FROM vexel.fx_correction_journals j WHERE j.correction_id=c.id) AS postings
    FROM vexel.fx_corrections c JOIN vexel.fx_settlements s USING(execution_id) WHERE c.id=$1`,[correction]);
  expect(restated).toEqual({replacement:"-56",original:"-54",postings:6});
  expect((await call(fxPath+"/valuation",token)).body).toMatchObject({balance:"49944",realizedPnl:"-56"});
  const concurrent=await Promise.all(Array.from({length:16},()=>db.transaction(async client=>{
    const policy=await financeVersion(client,"conversion","JPY");
    return (await convert(client,policy,"EUR","JPY","-0.30",correctionClock.at))?.amount;
  })));
  expect(concurrent).toEqual(Array(16).fill("-56"));
  expect((await call(financePath+"/reconciliation",finance)).body).toMatchObject({reconciled:true,exceptions:[]});
  await setupFinance("currency","KWD",{currencyPrecision:3,accountingPrecision:3,minorUnits:3,rounding:"half_even",virtualFunding:true});
  const kwd=await call("/accounts",token,{currency:"KWD"});
  const kwdPath=`/accounts/${kwd.body.id}/deposits`;
  expect((await call(kwdPath,token,{currency:"KWD",amount:"2.345"},randomUUID())).body).toMatchObject({amount:"2.345"});
  expect((await call(kwdPath,token,{currency:"KWD",amount:"2.3456"},randomUUID())).status).toBe(400);

  const chartKeys=["customerCash","customerTrading","openValuation","realizedProfit","dealingProfit","commission","spread",
    "financingIncome","financingExpense","swapIncome","swapExpense","fxProfit","fxClearing","paymentClearing","depositLiability",
    "withdrawalLiability","rounding","adjustment","customerClearing","functionalReporting"];
  const mapping=Object.fromEntries(chartKeys.map(key=>[key,key.replace(/[A-Z]/g,letter=>"_"+letter.toLowerCase())]));
  await setupFinance("chart","fixture-entity",{functionalCurrency:"USD",spreadRecognition:"markup_reclassification",...mapping});
  const commissionId=await setupFinance("commission","fixture-fee",{chartScope:"fixture-entity",currency:"EUR",
    method:"per_lot",rate:"1",minimum:"0.10",chargeOn:"both"});
  const cutoff=new Date(Date.now()+5500);
  const rolloverRule=await setupFinance("financing","fixture-rollover",{chartScope:"fixture-entity",currency:"EUR",
    zone:"America/New_York",method:"fixed",category:"swap",longRate:"-2",shortRate:"1",
    windows:[{at:cutoff.toISOString(),until:new Date(cutoff.getTime()+30000).toISOString(),multiplier:3}]});
  const chargedSpec=await propose("specification",{...feed,method:"linear",profitCurrency:"EUR",contractSize:"100",
    minLots:"0.01",maxLots:"1",lotStep:"0.01",tickSize:"0.01",pricePrecision:2,
    feeTreatment:"governed",commissionScope:"fixture-fee",financingTreatment:"governed",financingScope:"fixture-rollover"});
  expect((await transition(euro,"retire",ops)).status).toBe(201);
  expect((await transition(chargedSpec,"review",finance)).status).toBe(201);
  expect((await transition(chargedSpec,"activate",ops)).status).toBe(201);
  await ingest(11);
  const chargedQuote=(await market.snapshot()).find(row=>row.instrumentId===id)?.quote;
  const chargeOrder={...open,quoteId:chargedQuote.id,requestedPrice:"100.16"};
  const commissionKey=randomUUID();
  const chargedLong=await call(fxPath+"/orders",token,chargeOrder,commissionKey);
  expect(chargedLong.body).toMatchObject({status:"filled",contractVersion:chargedSpec});
  expect((await call(fxPath+"/orders",token,chargeOrder,commissionKey)).body).toEqual(chargedLong.body);
  const chargedShort=await call(fxPath+"/orders",token,{...chargeOrder,side:"sell",requestedPrice:"100.13"},randomUUID());
  expect(chargedShort.body).toMatchObject({status:"filled",contractVersion:chargedSpec});
  expect((await call(fxPath+"/valuation",token)).body.valuation).toMatchObject({unrealizedPnl:"-112"});
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,cutoff.getTime()-Date.now()+35)));
  const rolloverPath=`/admin/financing/policies/${rolloverRule}/rollover`;
  const [rollA,rollB]=await Promise.all([call(rolloverPath,ops,{}),call(rolloverPath,ops,{})]);
  expect([...rollA.body.posted,...rollB.body.posted]).toHaveLength(2);
  expect((await call(rolloverPath,ops,{})).body.posted).toEqual([]);
  const {rows:financing}=await db.pool.query(`SELECT (evidence->>'raw')::numeric::text AS raw,account_delta::text
    FROM vexel.trade_charges WHERE rule_id=$1 ORDER BY account_delta`,[rolloverRule]);
  expect(financing).toEqual([{raw:"-0.6",account_delta:"-112"},{raw:"0.3",account_delta:"50"}]);
  await ingest(12);
  const closeQuote=(await market.snapshot()).find(row=>row.instrumentId===id)?.quote;
  const reductionOrder={...chargeOrder,quoteId:closeQuote.id,side:"sell",requestedPrice:"100.13",positionId:chargedLong.body.positionId};
  for (const lots of ["0.04","0.06"]) {
    const close=await call(fxPath+"/orders",token,{...reductionOrder,lots},randomUUID());
    expect(close.body).toMatchObject({status:"filled"});
  }
  expect((await call(fxPath+"/orders",token,{...chargeOrder,quoteId:closeQuote.id,positionId:chargedShort.body.positionId},randomUUID())).body)
    .toMatchObject({status:"filled"});
  expect((await db.pool.query("SELECT count(*)::int AS total FROM vexel.trade_charges WHERE rule_id=$1",[commissionId])).rows[0].total).toBe(5);
  const rounding=await setupFinance("residual","fixture-jpy",{chartScope:"fixture-entity",currency:"JPY",
    mode:"toward_zero",orientation:"positive_rounding_debit"});
  const roundingPath=`/admin/rounding/policies/${rounding}/realize`;
  expect((await call(roundingPath,ops,{})).body).toMatchObject({posted:true,amount:"1",carry:{numerator:"9",denominator:"10"}});
  expect((await call(roundingPath,ops,{})).body).toMatchObject({posted:false});
  await app.close();
  app=await createApp();
  db=app.get(Database);
  market=app.get(MarketStore);
  await app.listen(0,"127.0.0.1");
  base=await app.getUrl();
  expect((await call(rolloverPath,ops,{})).body.posted).toEqual([]);
  expect((await db.pool.query("SELECT count(*)::int AS total FROM vexel.trade_charges WHERE rule_id=$1",[rolloverRule])).rows[0].total).toBe(2);
  expect((await call(financePath+"/reconciliation",finance)).body)
    .toMatchObject({reconciled:true,chargeExceptions:[],roundingExceptions:[],executionExceptions:[]});

  await setupFinance("chart","other-entity",{functionalCurrency:"EUR",...mapping});
  const secondEmail=`${randomUUID()}@example.test`;
  expect((await call("/onboarding/registrations",undefined,{email:secondEmail,password,displayName:"Second fixture",
    invitation:process.env.DEMO_INVITATION_CODE})).status).toBe(201);
  const otherToken=(await call("/auth/login",undefined,{email:secondEmail,password})).body.token;
  async function assigned(owner:string,entity:string,currency:string,accountType="retail") {
    const result=await call("/accounts",owner,{currency});
    expect(result.status).toBe(201);
    await setupFinance("accounting_assignment",result.body.id,{entity,accountType});
    return String(result.body.id);
  }
  const wallet=await assigned(token,"fixture-entity","JPY","cash");
  const trading=await assigned(token,"fixture-entity","JPY");
  const other=await assigned(otherToken,"other-entity","EUR");
  const {rows:[fixtureConversion]}=await db.pool.query("SELECT terms FROM vexel.finance_versions WHERE id=$1",[fc]);
  const entityConversion=await setupFinance("conversion","fixture-entity:JPY",fixtureConversion.terms);
  await setupFinance("conversion","other-entity:EUR",{...fixtureConversion.terms,functionalCurrency:"EUR"});
  await setupFinance("payment_entitlement","verified-fixture",{provider:"verified-fixture",environment:"demo"});
  let payments=app.get(PaymentEvidenceService);
  const observations=new Map<string,VerifiedPayment>();
  const adapter={provider:"verified-fixture",async verify(key:string){return observations.get(key);}};
  async function payment(account:string,direction:"deposit"|"withdrawal",currency:string,amount:string) {
    const transaction=randomUUID();
    observations.set(transaction,{transaction,account,direction,currency,amount,evidence:{fixture:true,confirmed:true}});
    return payments.ingest(adapter,transaction);
  }
  await expect(payments.ingest(adapter,"unknown")).rejects.toThrow("verified");
  const walletEndpoint=`/accounts/${wallet}`;
  const tradingEndpoint=`/accounts/${trading}`;
  const paymentId=await payment(wallet,"deposit","JPY","20000");
  expect((await call(walletEndpoint+"/deposits",token,{currency:"JPY",amount:"20000"},randomUUID())).status).toBe(400);
  const deposit={currency:"JPY",amount:"20000",paymentId};
  const depositKey=randomUUID();
  const fundedWallet=await call(walletEndpoint+"/deposits",token,deposit,depositKey);
  expect(fundedWallet.status).toBe(201);
  expect((await call(walletEndpoint+"/deposits",token,deposit,depositKey)).body).toEqual(fundedWallet.body);
  expect((await call(walletEndpoint+"/deposits",token,deposit,randomUUID())).status).toBe(409);
  expect((await call("/transfers",token,{sourceId:wallet,destinationId:trading,currency:"JPY",amount:"10000"},randomUUID())).status).toBe(201);
  const otherPayment=await payment(other,"deposit","EUR","50");
  const otherDeposit=await call(`/accounts/${other}/deposits`,otherToken,{currency:"EUR",amount:"50",paymentId:otherPayment},randomUUID());
  expect(otherDeposit.status).toBe(201);
  const {rows:[providerDeposit]}=await db.pool.query("SELECT provider_transaction FROM vexel.payment_evidence WHERE id=$1",[otherPayment]);
  const refundTransaction=randomUUID();
  observations.set(refundTransaction,{transaction:refundTransaction,account:other,direction:"refund",currency:"EUR",amount:"50",
    evidence:{fixture:true,originalProviderTransaction:providerDeposit.provider_transaction}});
  const refundPayment=await payments.ingest(adapter,refundTransaction);
  const refund=await setupFinance("cash_refund",otherDeposit.body.id,{paymentId:refundPayment});
  const refundPath=`/admin/entity-accounting/refunds/${refund}`;
  expect((await call(refundPath,ops,{})).body).toMatchObject({status:"posted"});
  expect((await call(refundPath,ops,{})).body).toMatchObject({status:"posted"});
  expect((await call(`/accounts/${other}/valuation`,otherToken)).body.balance).toBe("0");
  await setupFinance("commission","fixture-fee:retail",{chartScope:"fixture-entity",currency:"EUR",
    method:"per_lot",rate:"1",minimum:"0.10",chargeOn:"both"});
  const entityCutoff=new Date(Date.now()+4500);
  const entityRule=await setupFinance("financing","entity-rollover",{chartScope:"fixture-entity",currency:"EUR",
    zone:"America/New_York",method:"fixed",category:"swap",longRate:"-2",shortRate:"1",
    windows:[{at:entityCutoff.toISOString(),until:new Date(entityCutoff.getTime()+500).toISOString(),
      recoverUntil:new Date(entityCutoff.getTime()+30000).toISOString(),multiplier:3}]});
  const entitySpec=await propose("specification",{...feed,method:"linear",profitCurrency:"EUR",contractSize:"100",
    minLots:"0.01",maxLots:"1",lotStep:"0.01",tickSize:"0.01",pricePrecision:2,
    feeTreatment:"governed",commissionScope:"fixture-fee",financingTreatment:"governed",financingScope:"entity-rollover"});
  expect((await transition(chargedSpec,"retire",ops)).status).toBe(201);
  expect((await transition(entitySpec,"review",finance)).status).toBe(201);
  expect((await transition(entitySpec,"activate",ops)).status).toBe(201);
  await ingest(13);
  await ingest(14);
  const openingQuote=(await market.snapshot()).find(row=>row.instrumentId===id)?.quote;
  expect(openingQuote).toMatchObject({ask:"100.16"});
  const entityFill=await call(tradingEndpoint+"/orders",token,{...chargeOrder,quoteId:openingQuote.id},randomUUID());
  expect(entityFill.body).toMatchObject({status:"filled",contractVersion:entitySpec});
  expect((await call(tradingEndpoint+"/valuation",token)).body).toMatchObject({balance:"9981",valuation:{unrealizedPnl:"-56"}});
  expect((await call(`/admin/entity-accounting/valuation/${trading}`,finance)).body)
    .toMatchObject({reconciled:true,expected:{unrealizedPnl:"-56",usedMargin:"100"}});
  const {rows:[approver]}=await db.pool.query("SELECT activator FROM vexel.finance_activations WHERE version_id=$1",[entityRule]);
  await setupFinance("rollover_runner",approver.activator,{enabled:true});
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,entityCutoff.getTime()-Date.now()+750)));
  await app.close();
  const originalRunner=process.env.ROLLOVER_SERVICE_ACTOR;
  process.env.ROLLOVER_SERVICE_ACTOR=approver.activator;
  try {
    app=await createApp();
    db=app.get(Database);
    market=app.get(MarketStore);
    payments=app.get(PaymentEvidenceService);
    await app.listen(0,"127.0.0.1");
    base=await app.getUrl();
    let settled=0;
    for (let attempt=0;attempt<50 && !settled;attempt++) {
      settled=(await db.pool.query("SELECT count(*)::int AS count FROM vexel.trade_charges WHERE rule_id=$1",[entityRule])).rows[0].count;
      if (!settled) await new Promise(resolve=>setTimeout(resolve,100));
    }
    expect(settled).toBe(1);
  } finally {
    if (originalRunner===undefined) delete process.env.ROLLOVER_SERVICE_ACTOR;
    else process.env.ROLLOVER_SERVICE_ACTOR=originalRunner;
  }
  expect((await call(`/admin/financing/policies/${entityRule}/rollover`,ops,{})).body.posted).toEqual([]);
  await ingest(15);
  await ingest(16);
  const finalQuote=(await market.snapshot()).find(row=>row.instrumentId===id)?.quote;
  for (const lots of ["0.04","0.06"]) {
    const trade=await call(tradingEndpoint+"/orders",token,{...chargeOrder,side:"sell",requestedPrice:"100.13",lots,
      quoteId:finalQuote.id,positionId:entityFill.body.positionId},randomUUID());
    expect(trade.body).toMatchObject({status:"filled"});
  }
  const {rows:[originalFee]}=await db.pool.query("SELECT id FROM vexel.trade_charges WHERE execution_id=$1",[entityFill.body.executionId]);
  const {rows:[restatementTime]}=await db.pool.query("SELECT clock_timestamp() AS at");
  const fix=await setupFinance("charge_correction",originalFee.id,{raw:"-0.20",cutoff:restatementTime.at.toISOString(),policyId:entityConversion});
  const fixPath=`/admin/entity-accounting/corrections/${fix}`;
  expect((await call(fixPath,ops,{})).body).toMatchObject({status:"posted"});
  expect((await call(fixPath,ops,{})).body).toMatchObject({status:"posted"});
  const withdrawal=await payment(trading,"withdrawal","JPY","500");
  const withdrawalPayload={currency:"JPY",amount:"500",paymentId:withdrawal};
  const withdrawalKey=randomUUID();
  const settledWithdrawal=await call(tradingEndpoint+"/withdrawals",token,withdrawalPayload,withdrawalKey);
  expect(settledWithdrawal.status).toBe(201);
  const simultaneous=await Promise.all(Array.from({length:12},()=>call("/transfers",token,
    {sourceId:wallet,destinationId:trading,currency:"JPY",amount:"1"},randomUUID())));
  expect(simultaneous.every(response=>response.status===201)).toBe(true);
  await app.close();
  app=await createApp();
  db=app.get(Database);
  await app.listen(0,"127.0.0.1");
  base=await app.getUrl();
  expect((await call(tradingEndpoint+"/withdrawals",token,withdrawalPayload,withdrawalKey)).body).toEqual(settledWithdrawal.body);
  const reports="/admin/entity-accounting/fixture-entity";
  await expect(db.transaction(async client=>{
    await client.query(`SELECT vexel.post_entity_pair($1,'fixture_unmatched',$2,'customer','customer','JPY',
      clock_timestamp(),'customerClearing','customerTrading',NULL,$1,1,'{}')`,[trading,randomUUID()]);
    expect((await client.query("SELECT reason FROM vexel.entity_reconciliation_exceptions WHERE source_id=$1",[trading])).rows)
      .toContainEqual({reason:"account_event_reconstruction_mismatch"});
    throw new Error("abort fixture exception");
  })).rejects.toThrow("abort fixture exception");
  expect((await call(reports+"/reconciliation",finance)).body).toMatchObject({reconciled:true,exceptions:[]});
  const statement=(await call(tradingEndpoint+"/statement",token)).body.rows;
  expect(statement.map((row:{eventType:string})=>row.eventType)).toEqual(expect.arrayContaining(["cash","commission","financing","trade_fx","charge_reversal","charge_replacement"]));
  expect((await call(tradingEndpoint+"/statement",otherToken)).body.rows).toEqual([]);
  const result=(await call(reports+"/trial-balance",finance)).body.rows;
  expect(result).toContainEqual(expect.objectContaining({code:"spread",book:"broker",currency:"EUR"}));
  expect(result).toContainEqual(expect.objectContaining({code:"customer_cash",book:"customer",currency:"JPY"}));
  const nets=new Map<string,bigint>();
  for (const row of result) {
    const key=row.book+":"+row.currency;
    const atoms=(value:string)=>BigInt(value.split(".")[0])*100n+BigInt((value.split(".")[1] ?? "").padEnd(2,"0"));
    nets.set(key,(nets.get(key) ?? 0n)+atoms(row.debits)-atoms(row.credits));
  }
  expect([...nets.values()]).toEqual([...nets.values()].map(()=>0n));
  expect((await call("/admin/entity-accounting/other-entity/trial-balance",finance)).body.rows).toHaveLength(4);
  expect((await call("/admin/entity-accounting/other-entity/reconciliation",finance)).body).toMatchObject({reconciled:true,exceptions:[]});
  market=app.get(MarketStore);
  await ingest(17);
  await ingest(18);
  const protectionQuote=(await market.snapshot()).find(row=>row.instrumentId===id)?.quote;
  const protectedTrade=await call(tradingEndpoint+"/orders",token,{...chargeOrder,quoteId:protectionQuote.id},randomUUID());
  expect(protectedTrade.body.status).toBe("filled");
  const entityInstructions=tradingEndpoint+"/automation";
  const protective=await call(entityInstructions,token,{instrumentId:id,kind:"protection",side:"sell",
    positionId:protectedTrade.body.positionId,stopLoss:"100.10",takeProfit:"100.18",trail:"0.05"},randomUUID());
  expect(protective.body).toMatchObject({status:"working"});
  const daemon=app.get(TradeAutomation);
  await ingest(19,0,true);
  await Promise.all([daemon.activate(protective.body.id),daemon.activate(protective.body.id)]);
  expect((await call(entityInstructions,token)).body.instructions)
    .toContainEqual(expect.objectContaining({id:protective.body.id,status:"filled",reason:"take_profit"}));
  const expiryAt=Date.now()+3000;
  const expiry=await call(entityInstructions,token,{...terms,expiresAt:new Date(expiryAt).toISOString()},randomUUID());
  expect(expiry.body).toMatchObject({status:"working"});
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,expiryAt-Date.now()+50)));
  await daemon.activate(expiry.body.id);
  expect((await call(entityInstructions,token)).body.instructions)
    .toContainEqual(expect.objectContaining({id:expiry.body.id,status:"expired"}));
  const automatedRisk=await propose("risk",{fixedMarginPerLot:"1000",maxAccountLots:"1",maxGrossLots:"20",marginCurrency:"JPY",
    automation:"liquidation_v1",unavailableValuation:"hold",marginCallPercent:"20000",stopOutPercent:"15000",
    liquidationPriority:"oldest_first"});
  expect((await transition(automatedRisk,"review",finance)).status).toBe(201);
  expect((await transition(japanRisk,"retire",ops)).status).toBe(201);
  expect((await transition(automatedRisk,"activate",ops)).status).toBe(201);
  await ingest(20);
  await ingest(21);
  const riskQuote=(await market.snapshot()).find(row=>row.instrumentId===id)?.quote;
  const riskTrade=await call(tradingEndpoint+"/orders",token,{...chargeOrder,quoteId:riskQuote.id},randomUUID());
  expect(riskTrade.body).toMatchObject({status:"filled"});
  await Promise.all([daemon.monitorRisk(trading),daemon.monitorRisk(trading)]);
  const scan=await call(tradingEndpoint+"/automation",token);
  expect(scan.body.risk).toContainEqual(expect.objectContaining({status:"stop_out",order_id:expect.any(String)}));
  expect((await call(tradingEndpoint+"/positions",token)).body.positions).toEqual([]);
  expect((await db.pool.query("SELECT count(*)::int AS count FROM vexel.execution_fills WHERE position_id=$1",[riskTrade.body.positionId])).rows[0].count).toBe(2);
  await daemon.monitorRisk(trading);
  expect((await call(tradingEndpoint+"/automation",token)).body.risk).toContainEqual(expect.objectContaining({status:"healthy"}));
  expect((await call(reports+"/reconciliation",finance)).body).toMatchObject({reconciled:true,exceptions:[]});
  // Synthetic PostgreSQL fixture exercises the permission boundary, never the real provider.
  const livePolicy=await call(`/admin/market/instruments/${id}/policies`,catalog,{provider:"kraken-spot",
    providerSymbol:"BTC/USD",tick:"0.01",spreadTicks:3,maxSpreadTicks:6,maxAgeMs:6000,
    futureSkewMs:0,maxMoveBps:100,recoveryTicks:2});
  expect(livePolicy.status).toBe(201);
  expect((await call(`/admin/market/policies/${livePolicy.body.id}/approval`,ops,{reason:"Synthetic isolation fixture"})).status).toBe(201);
  const liveTick=async (n:number,tradeId?:string)=>{
    const t=Date.now();
    return market.ingest({provider:"kraken-spot",dataset:"kraken-spot-wsv2-book",symbol:"BTC/USD",
      epoch,sourceSequence:String(n).padStart(4,"0"),sourceAt:new Date(t).toISOString(),receivedAt:t,replayAt:t,tradeId,
      raw:{syntheticFixture:true},bid:"100.14",ask:"100.16"});
  };
  await liveTick(1);
  expect((await market.snapshot()).find(row=>row.instrumentId===id))
    .toMatchObject({pricingStatus:"LIVE_PERMISSION_PENDING",quote:null});
  expect(await market.liveSymbols()).not.toContain("BTC/USD");
  const liveTerms={provider:"kraken-spot",feed:"kraken-spot-wsv2-book",providerSymbol:"BTC/USD",
    liveStatus:"LIVE_AUTHORIZED",internalUse:true,customerDisplay:true,derivedPricing:true,commercialExecution:true,
    agreementReference:"synthetic internal test fixture only"};
  const liveRights=await propose("entitlement",liveTerms);
  expect((await transition(rights,"retire",ops)).status).toBe(201);
  expect((await transition(liveRights,"review",finance)).status).toBe(201);
  expect((await transition(liveRights,"activate",ops)).status).toBe(201);
  expect(await market.liveSymbols()).toContain("BTC/USD");
  await liveTick(2);
  await liveTick(3);
  const approvedLive=(await market.snapshot()).find(row=>row.instrumentId===id);
  expect(approvedLive).toMatchObject({pricingStatus:"LIVE_AUTHORIZED",quote:{bid:"100.13",ask:"100.16",priceOrigin:"live",executionEligible:false}});
  expect((await db.pool.query("SELECT quote_id FROM vexel.live_executable_quote_candidates WHERE quote_id=$1",
    [approvedLive.quote.id])).rowCount).toBe(0);
  expect(await db.transaction(client=>market.lockUsableQuote(client,id,approvedLive.quote.id))).toBeUndefined();
  expect((await call(path,token,{...open,quoteId:approvedLive.quote.id},randomUUID())).body)
    .toMatchObject({status:"rejected",quoteId:null,displayedPrice:null,executionId:null});
  await market.guard("kraken-spot","feed_disconnected");
  expect((await market.snapshot()).find(row=>row.instrumentId===id)).toMatchObject({pricingStatus:"UNAVAILABLE",quote:null});
  await liveTick(4);
  await liveTick(5);
  expect((await market.snapshot()).find(row=>row.instrumentId===id)?.quote).toMatchObject({priceOrigin:"live"});
  await liveTick(6,"verified-before-retirement");
  expect((await transition(liveRights,"retire",ops)).status).toBe(201);
  expect(await market.liveSymbols()).not.toContain("BTC/USD");
  expect((await market.snapshot()).find(row=>row.instrumentId===id)?.quote).toBeNull();
  await liveTick(7,"ignored-after-retirement");

  const from=Date.now()+2000,to=from+2500;
  const scheduled=await propose("entitlement",liveTerms,new Date(from).toISOString(),new Date(to).toISOString());
  expect((await transition(scheduled,"review",finance)).status).toBe(201);
  expect((await transition(scheduled,"activate",ops)).status).toBe(201);
  expect(await market.liveSymbols()).not.toContain("BTC/USD");
  await liveTick(8,"ignored-before-effective");
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,from-Date.now()+40)));
  expect(await market.liveSymbols()).toContain("BTC/USD");
  await liveTick(9);
  await liveTick(10);
  expect(Date.parse((await market.snapshot()).find(row=>row.instrumentId===id)?.quote.validUntil)).toBe(to);
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,to-Date.now()+40)));
  expect(await market.liveSymbols()).not.toContain("BTC/USD");
  expect((await market.snapshot()).find(row=>row.instrumentId===id)?.quote).toBeNull();
  await liveTick(11,"ignored-after-expiry");
  const trades=await db.pool.query("SELECT trade_id FROM vexel.live_market_trades WHERE entitlement_id=ANY($1::uuid[])",
    [[liveRights,scheduled]]);
  expect(trades.rows).toEqual([{trade_id:"verified-before-retirement"}]);
});
