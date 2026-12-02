import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { ApiContext } from "./context";
import { audit, Database, lockActor } from "./database";
import type { AccountStatusDto, CustomerStatusDto, InstrumentDto, ListingDto, UserStatusDto } from "./dto";

const targets = {
  user: { table: "users", condition: " AND role='customer'" },
  customer: { table: "customers", condition: "" },
  account: { table: "trading_accounts", condition: "" },
} as const;

@Injectable()
export class AdminService {
  constructor(private readonly db: Database) {}

  async users() {
    const { rows } = await this.db.pool.query(
      `SELECT id,email,display_name AS "displayName",role,status,created_at AS "createdAt"
       FROM vexel.users ORDER BY created_at DESC,id DESC LIMIT 100`,
    );
    return { mode: "demo", users: rows };
  }

  async customers(search="",before?:string) {
    const { rows } = await this.db.pool.query(
        `SELECT c.id,c.user_id AS "userId",u.display_name AS "displayName",u.email,c.status,c.created_at AS "createdAt"
         FROM vexel.customers c JOIN vexel.users u ON u.id=c.user_id
         WHERE ($1='' OR strpos(lower(u.display_name),lower($1))>0 OR strpos(lower(u.email),lower($1))>0
           OR c.id::text=$1 OR u.id::text=$1 OR c.status=$1)
           AND ($2::uuid IS NULL OR (c.created_at,c.id)<(SELECT created_at,id FROM vexel.customers WHERE id=$2))
         ORDER BY c.created_at DESC,c.id DESC LIMIT 51`,[search,before ?? null],
    );
    const customers=rows.slice(0,50);
    return { mode: "demo", customers,nextCursor:rows.length>50 ? customers.at(-1)?.id : null };
  }

  async accounts() {
    const { rows } = await this.db.pool.query(
      `SELECT id,customer_id AS "customerId",status,currency,created_at AS "createdAt"
       FROM vexel.trading_accounts ORDER BY created_at DESC,id DESC LIMIT 100`,
    );
    return { mode: "demo", accounts: rows };
  }

  async status({ actor, correlation }: ApiContext, target: keyof typeof targets, id: string, input: UserStatusDto | CustomerStatusDto | AccountStatusDto) {
    const { table, condition } = targets[target];
    return this.db.transaction(async client => {
      await lockActor(client, actor);
      const { rows: [before] } = await client.query<{ status: string }>(
        `SELECT status FROM vexel.${table} WHERE id=$1${condition} FOR UPDATE`, [id],
      );
      if (!before) throw new NotFoundException("Demo record not found");
      await client.query(`UPDATE vexel.${table} SET status=$2 WHERE id=$1`, [id, input.status]);
      if (target === "user" && input.status === "disabled") {
        await client.query("DELETE FROM vexel.sessions WHERE user_id=$1", [id]);
      }
      await audit(client, actor.id, `${target}.status`, target, id, correlation, { previous: before.status, current: input.status, reason: input.reason });
      return { id, status: input.status, mode: "demo" };
    });
  }

  async instruments(listedOnly: boolean) {
    const { rows } = await this.db.pool.query(
      `SELECT id,symbol,name,asset_class AS "assetClass",base_currency AS "baseCurrency",quote_currency AS "quoteCurrency",listed
       FROM vexel.instruments WHERE ($1=false OR listed) ORDER BY symbol LIMIT 100`, [listedOnly],
    );
    return { mode: "demo", tradingEnabled: false, instruments: rows };
  }

  async createInstrument({ actor, correlation }: ApiContext, input: InstrumentDto) {
    return this.db.transaction(async client => {
      await lockActor(client, actor);
      const id = randomUUID();
      const result = await client.query(
        "INSERT INTO vexel.instruments (id,symbol,name,asset_class,base_currency,quote_currency) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (symbol) DO NOTHING",
        [id, input.symbol, input.name, input.assetClass, input.baseCurrency, input.quoteCurrency],
      );
      if (!result.rowCount) throw new ConflictException("Instrument symbol already exists");
      await audit(client, actor.id, "instrument.create", "instrument", id, correlation, { ...input });
      return { id, ...input, listed: false, tradingEnabled: false, mode: "demo" };
    });
  }

  async listing({ actor, correlation }: ApiContext, id: string, input: ListingDto) {
    return this.db.transaction(async client => {
      await lockActor(client, actor);
      const { rows: [before] } = await client.query<{ listed: boolean }>("SELECT listed FROM vexel.instruments WHERE id=$1 FOR UPDATE", [id]);
      if (!before) throw new NotFoundException("Instrument not found");
      const listed = input.status === "listed";
      await client.query("UPDATE vexel.instruments SET listed=$2 WHERE id=$1", [id, listed]);
      await audit(client, actor.id, "instrument.listing", "instrument", id, correlation, { previous: before.listed, current: listed, reason: input.reason });
      return { id, listed, tradingEnabled: false, mode: "demo" };
    });
  }

  async auditEvents() {
    const { rows } = await this.db.pool.query(
      `SELECT id,actor_id AS "actorId",action,target_type AS "targetType",target_id AS "targetId",correlation_id AS "correlationId",details,created_at AS "createdAt"
       FROM vexel.audit_events ORDER BY id DESC LIMIT 100`,
    );
    return { mode: "demo", events: rows };
  }

  async operations() {
    const { rows } = await this.db.pool.query(`SELECT id,kind,source_id AS "sourceId",destination_id AS "destinationId",
      currency,amount::text,created_at AS "createdAt" FROM vexel.operations ORDER BY created_at DESC,id DESC LIMIT 100`);
    return { mode: "demo", operations: rows };
  }

  async journals(operationId: string) {
    const { rows } = await this.db.pool.query(
      `SELECT j.id,j.book,j.currency,j.posting_policy AS "postingPolicy",e.line_no AS "lineNumber",e.side,e.amount::text,
        a.code,a.trading_account_id AS "accountId"
       FROM vexel.journals j JOIN vexel.ledger_entries e ON e.journal_id=j.id
       JOIN vexel.ledger_accounts a ON a.id=e.ledger_account_id
       WHERE j.operation_id=$1 ORDER BY j.book,e.line_no`, [operationId],
    );
    if (!rows.length) throw new NotFoundException("Operation not found");
    return { mode: "demo", operationId, entries: rows };
  }

  async reconcile() {
    const { rows: [summary] } = await this.db.pool.query<{
      cutoff: Date; unbalancedJournals: string; missingJournals: string; customerLiabilities: string;
      customerControl: string; brokerSettlement: string; brokerOffset: string; reconciled: boolean;
    }>(`
      WITH totals AS (
        SELECT a.code,sum(CASE WHEN e.side='credit' THEN e.amount ELSE -e.amount END) AS net
        FROM vexel.ledger_entries e JOIN vexel.ledger_accounts a ON a.id=e.ledger_account_id WHERE a.currency='USD' GROUP BY a.code
      ), balances AS (
        SELECT coalesce(sum(net) FILTER (WHERE code='virtual_liability'),0) AS liability,
               coalesce(-sum(net) FILTER (WHERE code='virtual_control'),0) AS control,
               coalesce(-sum(net) FILTER (WHERE code='virtual_settlement'),0) AS settlement,
               coalesce(sum(net) FILTER (WHERE code='virtual_offset'),0) AS broker_offset
        FROM totals
      ), breaks AS (
        SELECT (SELECT count(*) FROM (
          SELECT j.id FROM vexel.journals j LEFT JOIN vexel.ledger_entries e ON e.journal_id=j.id WHERE j.currency='USD' GROUP BY j.id
          HAVING count(e.line_no) <> 2 OR sum(CASE WHEN e.side='debit' THEN e.amount ELSE -e.amount END) <> 0
        ) violations) AS unbalanced,
        (SELECT count(*) FROM (
          SELECT o.id FROM vexel.operations o LEFT JOIN vexel.journals j ON j.operation_id=o.id WHERE o.currency='USD' GROUP BY o.id
          HAVING count(j.id) <> CASE WHEN o.kind='transfer' THEN 1 ELSE 2 END
        ) missing) AS missing
      )
      SELECT statement_timestamp() AS cutoff,unbalanced::text AS "unbalancedJournals",missing::text AS "missingJournals",
        liability::text AS "customerLiabilities",control::text AS "customerControl",settlement::text AS "brokerSettlement",
        broker_offset::text AS "brokerOffset",unbalanced=0 AND missing=0 AND liability=control AND control=settlement AND settlement=broker_offset AS reconciled
      FROM balances CROSS JOIN breaks
    `);
    return { ...summary, mode: "demo", currency: "USD" };
  }
}
