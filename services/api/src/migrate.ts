import { Database } from "./database";
import { migrate } from "./migration-runner";

async function main() {
  if (process.env.TRADING_MODE !== "demo") throw new Error("TRADING_MODE must be demo");
  const db = new Database();
  try {
    await migrate(db.pool);
    console.log("Demo PostgreSQL migrations applied");
  } finally {
    await db.onApplicationShutdown();
  }
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : "Migration failed");
  process.exitCode = 1;
});
