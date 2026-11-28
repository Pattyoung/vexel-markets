import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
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
let testExitCode = 1;
try {
  let url = process.env.TEST_DATABASE_URL;
  if (!url) {
    const { default: EmbeddedPostgres } = await import("embedded-postgres");
    // Use the pinned test package's platform-specific pg_ctl to shut down cleanly on Windows too.
    const bundle = path.dirname(fileURLToPath(import.meta.resolve("embedded-postgres")));
    const { default: getBinaries } = await import(pathToFileURL(path.join(bundle, "binary.js")).href);
    const { pg_ctl: pgCtl } = await getBinaries();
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
    await control(pgCtl, ["-D", data, "-l", path.join(temporary, "postgres.log"), "-o", `-h 127.0.0.1 -p ${port}`, "-w", "start"]);
    stop = () => control(pgCtl, ["-D", data, "-m", "fast", "-w", "stop"]);
    url = `postgresql://postgres:${password}@127.0.0.1:${port}/postgres`;
  }

  const child = spawn(process.execPath, ["node_modules/jest/bin/jest.js", "--runInBand", "--config", "jest.config.cjs", "--testMatch", "**/*.integration.ts"], {
    env: { ...process.env, DATABASE_URL: url, TRADING_MODE: "demo", DEMO_INVITATION_CODE: randomBytes(32).toString("hex") },
    stdio: "inherit",
  });
  testExitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => resolve(code ?? 1));
  });
} finally {
  await stop?.();
  if (temporary && path.dirname(temporary) === path.resolve(tmpdir()) && path.basename(temporary).startsWith("vexel-pg-")) {
    await rm(temporary, { recursive: true, force: true });
  }
}
process.exit(testExitCode);
