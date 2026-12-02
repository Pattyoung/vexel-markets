import { ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { ApiContext } from "./context";
import { audit, Database, lockActor } from "./database";
import { currencyVersion } from "./fx";
import type { AccountDto } from "./dto";

export type TradingAccount = { id: string; currency: string; status: "active" | "restricted"; customer_id: string };

export async function activeCustomer(client: PoolClient, userId: string): Promise<string> {
  const { rows: [customer] } = await client.query<{ id: string; status: string }>("SELECT id,status FROM vexel.customers WHERE user_id=$1 FOR SHARE", [userId]);
  if (!customer || customer.status !== "eligible") throw new ForbiddenException("Demo customer is restricted");
  return customer.id;
}

@Injectable()
export class AccountsService {
  constructor(private readonly db: Database) {}

  async options() {
    return this.db.transaction(async client => {
      const {rows}=await client.query<{code:string}>(`SELECT DISTINCT scope AS code FROM vexel.effective_finance_versions
        WHERE kind='currency' AND scope ~ '^[A-Z]{3}$' ORDER BY scope`);
      const currencies=["USD"];
      for (const {code} of rows) if (code!=="USD" && await currencyVersion(client,code)) currencies.push(code);
      return {mode:"demo",currencies};
    });
  }

  async create({ actor, correlation }: ApiContext, input: AccountDto) {
    return this.db.transaction(async client => {
      await lockActor(client, actor);
      const customerId = await activeCustomer(client, actor.id);
      if (input.currency!=="USD" && !await currencyVersion(client,input.currency)) {
        throw new ConflictException("Account currency is unavailable");
      }
      const id = randomUUID();
      await client.query("INSERT INTO vexel.trading_accounts (id,customer_id,currency) VALUES ($1,$2,$3)", [id, customerId, input.currency]);
      await client.query(
        "INSERT INTO vexel.ledger_accounts (book,currency,code,trading_account_id) VALUES ('customer',$1,'virtual_liability',$2)",
        [input.currency, id],
      );
      await audit(client, actor.id, "account.create", "account", id, correlation, { currency: input.currency });
      return { id, currency: input.currency, status: "active", mode: "demo" };
    });
  }

  async list({ actor }: ApiContext) {
    const { rows } = await this.db.pool.query(
      `SELECT a.id,a.currency,a.status,a.created_at AS "createdAt" FROM vexel.trading_accounts a
       JOIN vexel.customers c ON c.id=a.customer_id WHERE c.user_id=$1 ORDER BY a.created_at DESC,a.id DESC LIMIT 100`, [actor.id],
    );
    return { mode: "demo", accounts: rows };
  }

  async balance({ actor }: ApiContext, id: string) {
    const { rows: [account] } = await this.db.pool.query(
      `SELECT a.id,a.currency,a.status,b.balance::text AS balance
       FROM vexel.trading_accounts a JOIN vexel.customers c ON c.id=a.customer_id
       JOIN vexel.effective_account_balances b ON b.account_id=a.id WHERE c.user_id=$1 AND a.id=$2`, [actor.id, id],
    );
    if (!account) throw new NotFoundException("Account not found");
    return { ...account, mode: "demo", funds: "virtual" };
  }
}

export async function lockAccounts(client: PoolClient, customerId: string, ids: string[], currency: string) {
  const { rows } = await client.query<TradingAccount>(
    `SELECT id,currency,status,customer_id FROM vexel.trading_accounts
     WHERE id=ANY($1::uuid[]) AND customer_id=$2 ORDER BY id FOR UPDATE`, [ids, customerId],
  );
  if (rows.length !== ids.length) throw new NotFoundException("Account not found");
  if (rows.some(account => account.status !== "active" || account.currency !== currency)) {
    throw new ConflictException("A demo account is restricted or uses another currency");
  }
}
