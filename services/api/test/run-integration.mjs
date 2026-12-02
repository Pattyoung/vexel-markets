import { Client } from "pg";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

function control(binary, args) {
  return new Promise((resolve, reject) => {
    const process = spawn(binary, args, { stdio: "ignore", windowsHide: true });
    process.once("error", reject);
    process.once("exit", code => code === 0 ? resolve() : reject(new Error(`pg_ctl ${args.at(-1)} failed (${code})`)));
  });
}

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await promisify(server.close.bind(server))();
  return port;
}

let temporary;
let stop;
let start;
let backup;
let testExitCode = 1;
const local = process.argv.includes("--local") || process.argv.includes("--local-check");
const browser = process.argv.includes("--browser");
try {
  let url = local || browser ? undefined : process.env.TEST_DATABASE_URL;
  if (!url) {
    const { default: EmbeddedPostgres } = await import("embedded-postgres");
    // Use the pinned test package's platform-specific pg_ctl to shut down cleanly on Windows too.
    const bundle = path.dirname(fileURLToPath(import.meta.resolve("embedded-postgres")));
    const { default: getBinaries } = await import(pathToFileURL(path.join(bundle, "binary.js")).href);
    const { pg_ctl: pgCtl } = await getBinaries();
    const originalLibraryPath = process.env.LD_LIBRARY_PATH;
    if (process.platform === "linux") {
      process.env.LD_LIBRARY_PATH = [path.resolve(path.dirname(pgCtl), "../lib"), originalLibraryPath].filter(Boolean).join(path.delimiter);
    }
    const port = await availablePort();
    const password = randomBytes(24).toString("hex");
    temporary = await mkdtemp(path.join(tmpdir(), "vexel-pg-"));
    const data = path.join(temporary, "pgdata");
    const database = new EmbeddedPostgres({
      databaseDir: data, port, user: "postgres", password,
      autoRehydrateSymlinks: true, authMethod: "scram-sha-256",
      initdbFlags: ["--locale=C", "--encoding=UTF8"],
      onLog: () => {}, onError: message => console.error(message),
    });
    await database.initialise();
    const boot = directory => control(pgCtl, ["-D", directory, "-l", path.join(temporary, "postgres.log"), "-o", `-h 127.0.0.1 -p ${port}`, "-w", "start"]);
    const shutdown = directory => control(pgCtl, ["-D", directory, "-m", "fast", "-w", "stop"]);
    start = () => boot(data);
    await start();
    stop = () => shutdown(data);
    const copy = path.join(temporary, "restored");
    backup = {
      capture: () => cp(data, copy, { recursive: true, errorOnExist: true, force: false }),
      start: () => boot(copy),
      stop: () => shutdown(copy),
    };
    url = `postgresql://postgres:${password}@127.0.0.1:${port}/postgres`;
  }

  const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../../..");
  const safeEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|comspec|temp|tmp|localappdata|appdata|userprofile|home|lang|playwright_channel|playwright_browsers_path)$/i.test(key)));
  const child = spawn(process.execPath, local ? ["test/local-acceptance.cjs", ...(process.argv.includes("--local-check") ? ["--check"] : [])] :
    browser ? ["node_modules/@playwright/test/cli.js","test",
    ...process.argv.slice(process.argv.indexOf("--browser")+1)] :
    ["node_modules/jest/bin/jest.js", "--runInBand", "--config", "jest.config.cjs", "--testMatch", "**/*.integration.ts"], {
    cwd:browser ? root : undefined,
    env: { ...(local ? safeEnvironment : process.env), DATABASE_URL: url, STAGING_E2E_DATABASE_URL:url, TRADING_MODE: "demo", DEMO_INVITATION_CODE: randomBytes(32).toString("hex") },
    stdio: local ? ["inherit","inherit","inherit","ipc"] : "inherit",
  });
  function stopLocal() { if (child.connected) child.send("stop"); }
  if (local) {
    process.on("SIGINT", stopLocal);
    process.on("SIGTERM", stopLocal);
  }
  testExitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => resolve(code ?? 1));
  });
  if (!local && !browser && testExitCode === 0 && start && stop) {
    const state = async () => {
      const client = new Client({ connectionString: url, connectionTimeoutMillis: 3000 });
      try {
        await client.connect();
        const { rows: [row] } = await client.query(`SELECT
          (SELECT count(*) FROM vexel.operations) AS operations,
          (SELECT count(*) FROM vexel.audit_events) AS audit,
          (SELECT count(*) FROM vexel.order_decisions) AS orders,
          (SELECT count(*) FROM vexel.requote_offers) AS requotes,
          (SELECT count(*) FROM vexel.requote_resolutions) AS resolutions,
          (SELECT count(*) FROM vexel.execution_fills) AS fills,
          (SELECT count(*) FROM vexel.execution_events) AS execution_events,
          (SELECT count(*) FROM vexel.execution_event_checkpoints) AS execution_checkpoints,
          (SELECT count(*) FROM vexel.execution_event_receipts) AS execution_receipts,
          (SELECT count(*) FROM vexel.fx_observations) AS fx_observations,
          (SELECT count(*) FROM vexel.fx_settlements) AS fx_settlements,
          (SELECT count(*) FROM vexel.fx_correction_journals) AS fx_corrections,
          (SELECT count(*) FROM vexel.trade_charges) AS trade_charges,
          (SELECT count(*) FROM vexel.charge_journals) AS charge_journals,
          (SELECT count(*) FROM vexel.rounding_batches) AS rounding_batches,
          (SELECT count(*) FROM vexel.entity_journals) AS entity_journals,
          (SELECT count(*) FROM vexel.payment_consumptions) AS payment_consumptions,
          (SELECT count(*) FROM vexel.cash_refunds) AS cash_refunds,
          (SELECT count(*) FROM vexel.charge_corrections) AS charge_corrections,
          (SELECT count(*) FROM vexel.crypto_deposit_credits) AS crypto_credits,
          (SELECT count(*) FROM vexel.crypto_withdrawal_settlements) AS crypto_settlements,
          (SELECT count(*) FROM vexel.crypto_withdrawal_decisions) AS crypto_decisions,
          (SELECT count(*) FROM vexel.identity_submissions) AS identity_submissions,
          (SELECT count(*) FROM vexel.identity_reviews) AS identity_reviews,
          (SELECT count(*) FROM vexel.identity_document_objects) AS identity_document_objects,
          (SELECT count(*) FROM vexel.identity_document_events) AS identity_document_events,
          (SELECT sum(balance)::text FROM vexel.account_balances) AS balance`);
        return JSON.stringify(row);
      } finally { await client.end(); }
    };
    const expected = await state();
    const shutdown = stop;
    await shutdown();
    stop = undefined;
    let unavailable = false;
    try { await state(); } catch { unavailable = true; }
    if (!unavailable) throw new Error("Expected the isolated database to be unavailable");
    await backup.capture();
    await start();
    stop = shutdown;
    if (await state() !== expected) throw new Error("Committed demo records changed after restart");
    console.log("Verified isolated PostgreSQL stop, unavailable state and committed-state recovery.");
    await stop();
    stop = undefined;
    await backup.start();
    stop = backup.stop;
    if (await state() !== expected) throw new Error("Committed demo records differ in the restored cold copy");
    console.log("Verified cold PostgreSQL copy restoration in a separate data directory.");
  }
} finally {
  await stop?.();
  if (temporary && path.dirname(temporary) === path.resolve(tmpdir()) && path.basename(temporary).startsWith("vexel-pg-")) {
    await rm(temporary, { recursive: true, force: true });
  }
}
process.exit(testExitCode);
