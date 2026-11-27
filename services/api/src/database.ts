import { ForbiddenException, Injectable, type OnApplicationShutdown } from "@nestjs/common";
import { Pool, type PoolClient } from "pg";

@Injectable()
export class Database implements OnApplicationShutdown {
  readonly pool: Pool;

  constructor() {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is required");
    this.pool = new Pool({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
    this.pool.on("error", () => console.error("An idle PostgreSQL connection was lost"));
  }

  async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async onApplicationShutdown() {
    await this.pool.end();
  }
}

export async function audit(client: PoolClient, actor: string, action: string, type: string, id: string, correlation: string, details: object = {}) {
  await client.query(
    "INSERT INTO vexel.audit_events (actor_id,action,target_type,target_id,correlation_id,details) VALUES ($1,$2,$3,$4,$5,$6)",
    [actor, action, type, id, correlation, details],
  );
}

export async function lockActor(client: PoolClient, actor: { id: string; role: string; tokenHash: string }) {
  const result = await client.query("SELECT id FROM vexel.users WHERE id=$1 AND status='active' AND role=$2 FOR SHARE", [actor.id, actor.role]);
  if (!result.rowCount) throw new ForbiddenException("Access no longer active");
  await lockSession(client, actor);
}

export async function lockSession(client: PoolClient, actor: { id: string; tokenHash: string }) {
  const session = await client.query("SELECT user_id FROM vexel.sessions WHERE token_hash=$1 AND user_id=$2 AND expires_at>now() FOR SHARE", [actor.tokenHash, actor.id]);
  if (!session.rowCount) throw new ForbiddenException("Session no longer active");
}
