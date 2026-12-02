const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const ts = require("typescript");

if (!process.send || !/^postgresql:\/\/postgres:[a-f0-9]{48}@127\.0\.0\.1:\d+\/postgres$/.test(process.env.DATABASE_URL ?? "")) {
  throw new Error("Start through pnpm local:acceptance to provision disposable PostgreSQL");
}

// The browser fixture normally runs through Jest or Playwright's TypeScript loader.
require.extensions[".ts"] = (module, filename) => {
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: filename,
  });
  module._compile(outputText, filename);
};

const { browserStaging, WebSocket } = require("./staging-browser-fixture.ts");
const root = path.resolve(__dirname, "../../..");
const terminal = "http://localhost:3102";
const admin = "http://localhost:3103";
const password = "Vexel-local-fixture-22!";
const emails = ["taylor@example.test", "jordan@example.test"];
const children = [];
let stop;
const stopping = new Promise(resolve => { stop = resolve; });
let requested = false;
function requestStop() {
  requested = true;
  stop();
}
process.on("message", message => { if (message === "stop") requestStop(); });
process.on("disconnect", requestStop);
process.on("SIGINT", requestStop);
process.on("SIGTERM", requestStop);

function start(file, args, cwd, env) {
  const child = spawn(process.execPath, [file, ...args], { cwd, env, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
  const finished = new Promise(resolve => {
    child.once("error", error => { console.error(error); resolve(1); });
    child.once("exit", code => resolve(code ?? 1));
  });
  children.push({ child, finished });
  return finished;
}

async function ready(url) {
  for (let attempt = 0; attempt < 180 && !requested; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (response.ok) return;
    } catch { /* Next may still be starting. */ }
    await delay(500);
  }
  throw new Error("Service did not become ready at " + url);
}

async function api(base, route, body, access, key) {
  const response = await fetch(base + route, {
    method: body ? "POST" : "GET",
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(access ? { Authorization: "Bearer " + access } : {}),
      ...(key ? { "Idempotency-Key": key } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(route + " returned HTTP " + response.status);
  return response.json();
}

async function checkStream(accessToken) {
  const socket = new WebSocket("ws://localhost:3102/v1/live/stream", { origin: terminal });
  const timer = AbortSignal.timeout(12000);
  try {
    await new Promise((resolve, reject) => {
      timer.addEventListener("abort", () => reject(timer.reason), { once: true });
      socket.once("error", reject);
      socket.once("close", () => reject(new Error("Terminal stream closed before sending a snapshot")));
      socket.once("open", () => socket.send(JSON.stringify({ accessToken })));
      socket.on("message", data => {
        const snapshot = JSON.parse(data.toString());
        if (snapshot.environment === "staging_test" && snapshot.accounts?.length === 2) resolve();
      });
    });
  } finally { socket.terminate(); }
}

async function main() {
  let fixture;
  let input;
  let refresh;
  let quoteWork = Promise.resolve();
  try {
    fixture = await browserStaging(process.env.DATABASE_URL, [terminal, admin], undefined, true, undefined,
      { reserve: true, maxProductLeverage:20 });
    const gateway = "http://127.0.0.1:" + fixture.port;
    const base = gateway + "/v1/live/";
    for (const [index, email] of emails.entries()) {
      await api(base, "auth/register", { email, password });
      await api(base, "auth/verify", { token: fixture.challenge(), password });
      await fixture.fund(email, index === 0 ? undefined : { account: randomUUID(), alternate: randomUUID() });
    }
    const {rows:customers}=await fixture.owner.query("SELECT identity_id FROM vexel_live.credentials WHERE email=ANY($1)",[emails]);
    const customerIds=customers.map(row=>row.identity_id);
    for (const [instrumentId,accountType,leverages] of [
      [fixture.instrument,"forex-training",[5,10]], [fixture.secondary.instrument,"metals-training",[10,20]],
    ]) {
      const route="operations/staging-policy/";
      const existing=await fixture.owner.query(`SELECT 1 FROM vexel_live.trading_versions WHERE instrument_id=$1
        AND kind='account_product' AND terms->>'accountType'=$2`,[instrumentId,accountType]);
      if (existing.rowCount) continue;
      const reason="Approved fictional acceptance fixture";
      const proposal=await api(base,route+"propose",{
        kind:"account_product",instrumentId,reason,effectiveFrom:new Date(Date.now()-1000).toISOString(),
        effectiveTo:new Date(Date.now()+3500000).toISOString(),
        terms:{accountType,legalEntity:"staging-fixture",currencies:["USD"],leverages,
          minimumLeverage:leverages[0],maximumLeverage:leverages.at(-1),maximumAccounts:4,customerIds,
          marginModel:"notional_v1",maintenanceFraction:"0.5",
          ...(accountType==="forex-training" ? {
            instruments:[fixture.instrument,fixture.secondary.instrument].map(id=>({id,maxLeverage:10,orderTypes:["market","limit"]})),
            assetClassLeverage:{forex:10,metals:10},leverageChanges:"new_exposure_v1",minimumBalance:{USD:"100"},
          } : {})},
      },fixture.authorToken);
      for (const [step,token] of [["review",fixture.reviewerToken],["finance",fixture.financeToken],["activate",fixture.activatorToken]]) {
        await api(base,route+step,{versionId:proposal.versionId,reason},token);
      }
    }

    // Only explicit, labelled fixture observations enter this database.
    const publish = (bid, ask, expired = false) => {
      quoteWork = quoteWork.catch(() => {}).then(async () => {
        await fixture.quote(bid, ask, expired);
        await fixture.secondary.quote("180", "180.02", expired);
      });
      return quoteWork;
    };
    await publish("100", "100.02");

    const demoEnv = {
      ...process.env, API_PORT: "3200", DEMO_STAFF_EMAIL: "ops@example.test",
      DEMO_STAFF_PASSWORD: password, DEMO_STAFF_TOTP_SECRET: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
      DEMO_STAFF_ROLE: "operations",
      VEXEL_LOCAL_DOCUMENT_SCANNER:"fixture",VEXEL_LOCAL_DOCUMENT_RETENTION_DAYS:"7",
    };
    if (await start(path.resolve("dist/migrate.js"), [], __dirname + "/..", demoEnv)) throw new Error("Demo migration failed");
    if (await start(path.resolve("dist/staff.js"), [], __dirname + "/..", demoEnv)) throw new Error("Demo staff bootstrap failed");
    const servers = [start(path.resolve("dist/main.js"), [], __dirname + "/..", demoEnv)];
    const origins = ["http://localhost:3100", "http://localhost:3101", terminal, admin];
    for (const [index, name] of ["website", "client-portal", "trading-terminal", "admin-dashboard"].entries()) {
      const cwd = path.join(root, "apps", name);
      servers.push(start(path.join(cwd, "node_modules/next/dist/bin/next"), [
        "dev", "--hostname", "127.0.0.1", "--port", String(3100 + index),
      ], cwd, {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(DATABASE_URL|STAGING_E2E_DATABASE_URL|DEMO_INVITATION_CODE|TRADING_MODE)$/.test(key))),
        NEXT_TELEMETRY_DISABLED: "1", DEMO_API_URL: "http://127.0.0.1:3200/v1",
        VEXEL_LOCAL_STAGING_GATEWAY: gateway, VEXEL_STAFF_STAGING_API_URL: gateway,
      }));
    }
    const failure = Promise.race(servers).then(() => {
      requestStop();
      return "service exited unexpectedly";
    });
    await Promise.all([...origins, terminal + "/live", admin + "/staging-policy", "http://127.0.0.1:3200/v1/health"].map(ready));
    await publish("100", "100.02");
    const session = await api(terminal + "/v1/live/", "auth/login", { email: emails[0], password });
    console.log("Verified customer login through the terminal gateway.");
    await checkStream(session.accessToken);
    await api(admin + "/api/", "staging-policy", undefined, fixture.authorToken);
    console.log("Verified all browsers routes, demo health, staging login, WebSocket snapshot and staff proxy.");
    if (process.argv.includes("--check")) {
      const { rows: [quote] } = await fixture.owner.query(
        "SELECT id,bid::text,ask::text FROM vexel_live.quotes WHERE instrument_id=$1 ORDER BY sequence DESC LIMIT 1", [fixture.instrument]);
      const order = { type: "market", instrument: fixture.instrument, quote: quote.id, lots: "0.1", side: "buy", price: quote.ask };
      const route = "accounts/" + fixture.account + "/orders";
      const gatewayBase = terminal + "/v1/live/";
      const key = randomUUID();
      for (let retry = 0; retry < 2; retry++) {
        const outcome = await api(gatewayBase, route, order, session.accessToken, key);
        if (outcome.status !== "filled") throw new Error("Staging smoke order did not commit");
      }
      const { rows: [counts] } = await fixture.owner.query(
        "SELECT (SELECT count(*)::int FROM vexel_live.fills) AS fills, (SELECT count(*)::int FROM vexel_live.terminal_events WHERE kind='valuation' AND evidence->>'reconciled'='true') AS reconciled");
      if (counts.fills !== 1 || counts.reconciled !== 1) throw new Error("Expected one committed and reconciled staging fill");
      console.log("Verified one reconciled PostgreSQL fill through the terminal proxy after replaying an identical request.");
      await require("./local-browser.cjs").verifyStagingBrowser({
        channel:process.env.PLAYWRIGHT_CHANNEL,password,account:fixture.account,closeAmount:"999.4",
        publish:()=>publish("100","100.02"),
      });
      const {rows:[closed]}=await fixture.owner.query(`SELECT count(*)::int AS fills,
        (SELECT count(*)::int FROM vexel_live.terminal_events WHERE kind='valuation' AND evidence->>'reconciled'='true') AS reconciled
        FROM vexel_live.fills`);
      if (closed.fills!==2 || closed.reconciled!==2) throw new Error("Expected two reconciled staging fills after browser closure");
      await require("./local-browser.cjs").verifyDemoBrowser({
        databaseUrl: process.env.DATABASE_URL, invitation: process.env.DEMO_INVITATION_CODE, password,
        artifactDirectory: path.join(root, "test-results", "local-acceptance"), channel: process.env.PLAYWRIGHT_CHANNEL,
        staffEmail:demoEnv.DEMO_STAFF_EMAIL,
        staffOtp:()=>require("../dist/auth").staffTotp(demoEnv.DEMO_STAFF_TOTP_SECRET).generate(),
      });
      console.log("Verified browser demo onboarding and virtual cash through the API and PostgreSQL.");
      return;
    }

    console.log("\nBrowser URLs");
    for (const url of [...origins, terminal + "/live", admin + "/staging-policy"]) console.log(url);
    console.log("Customer logins: " + emails.join(" or ") + " / " + password);
    console.log("Staff access tokens for /staging-policy (this run only)");
    for (const [role, token] of Object.entries({
      author: fixture.authorToken, reviewer: fixture.reviewerToken, finance: fixture.financeToken,
      activator: fixture.activatorToken, operations: fixture.operationsToken,
    })) console.log(role + " " + token);
    console.log("Demo API invitation: " + process.env.DEMO_INVITATION_CODE);
    console.log("Type quotes, higher, lower, stale, otp, challenge or quit and press Enter. Restart within one hour to reset all fixtures.");

    let marks = ["100", "100.02"];
    function report(error) { console.error("Fixture command failed:", error.message); }
    function schedule() {
      clearInterval(refresh);
      refresh = setInterval(() => publish(...marks).catch(report), 75000);
    }
    schedule();
    input = readline.createInterface({ input: process.stdin });
    input.on("line", line => {
      const command = line.trim().toLowerCase();
      if (command === "quit") requestStop();
      else if (command === "otp") {
        const { staffTotp } = require("../dist/auth");
        console.log(demoEnv.DEMO_STAFF_EMAIL, password, "current demo API OTP", staffTotp(demoEnv.DEMO_STAFF_TOTP_SECRET).generate());
      } else if (command === "challenge") {
        console.log("Latest local staging mail challenge:", fixture.challenge());
      } else if (command === "stale") {
        clearInterval(refresh);
        publish(...marks, true).then(() => console.log("Published expired fixtures. Type quotes to recover.")).catch(report);
      } else if (["quotes", "higher", "lower"].includes(command)) {
        marks = command === "higher" ? ["101", "101.02"] : command === "lower" ? ["99", "99.02"] : ["100", "100.02"];
        schedule();
        publish(...marks).then(() => console.log("Published TEST fixtures", ...marks)).catch(report);
      }
    });
    const result = await Promise.race([stopping, failure]);
    if (result) throw new Error(result);
  } finally {
    input?.close();
    clearInterval(refresh);
    await quoteWork.catch(() => {});
    for (const { child } of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map(({ finished }) => finished));
    await fixture?.close();
  }
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => { if (process.connected) process.disconnect(); });
