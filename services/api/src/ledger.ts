import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { activeCustomer, lockAccounts } from "./accounts";
import type { ApiContext } from "./context";
import { audit, Database, lockActor } from "./database";
import { postEntityCash } from "./entity-accounting";
import { currencyVersion, financeVersion } from "./fx";
import { requireWithdrawalIdentity } from "./manual-identity";

type Kind = "deposit" | "withdrawal" | "transfer";
type Command = { kind: Kind; sourceId?: string; destinationId?: string; paymentId?: string; currency: string; amount: string };
type Operation = { id: string; kind: Kind; sourceId: string | null; destinationId: string | null; amount: string; currency: string; correlationId: string; createdAt: Date };
const properties = `id,kind,source_id AS "sourceId",destination_id AS "destinationId",amount::text,currency,correlation_id AS "correlationId",created_at AS "createdAt"`;
const keyPattern = /^[A-Za-z0-9_-]{16,100}$/;
const receipt = (operation: Operation) => ({ ...operation, mode: "demo", funds: "virtual", status: "posted" });

@Injectable()
export class LedgerService {
  constructor(private readonly db: Database) {}

  async post({ actor, correlation }: ApiContext, requestKey: string | undefined, command: Command) {
    if (!requestKey || !keyPattern.test(requestKey)) throw new BadRequestException("A valid Idempotency-Key is required");
    if (!/^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,12})?$/.test(command.amount) || !/[1-9]/.test(command.amount)) {
      throw new BadRequestException("Amount must be a positive decimal");
    }
    const [whole,fraction=""] = command.amount.split(".");
    const significant = fraction.replace(/0+$/,"");
    const amount = significant ? whole+"."+significant.padEnd(2,"0") : whole+".00";
    const source = command.sourceId?.toLowerCase() ?? null;
    const destination = command.destinationId?.toLowerCase() ?? null;
    if (source && source === destination) throw new BadRequestException("Transfer accounts must be different");
    const fingerprint = createHash("sha256").update(JSON.stringify([command.kind, source, destination, command.currency, amount, ...(command.paymentId ? [command.paymentId] : [])])).digest("hex");

    return this.db.transaction(async client => {
      await lockActor(client, actor);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,260417))", [`${actor.id}:${requestKey}`]);
      const { rows: [previous] } = await client.query<Operation & { fingerprint: string }>(
        `SELECT ${properties},fingerprint FROM vexel.operations WHERE actor_id=$1 AND request_key=$2`, [actor.id, requestKey],
      );
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new ConflictException("Idempotency key already used for another request");
        const { fingerprint: _fingerprint, ...original } = previous;
        return receipt(original);
      }
      const authority = await financeVersion(client,"currency",command.currency);
      if (command.currency!=="USD" || significant.length>2 || authority) {
        const version = await currencyVersion(client,command.currency);
        if (!version || (command.currency!=="USD" && authority?.terms.virtualFunding!==true) ||
            significant.length>version.minorUnits) {
          throw new BadRequestException("Virtual funding is unavailable at this currency or precision");
        }
        await client.query(`INSERT INTO vexel.ledger_accounts (book,currency,code) VALUES
          ('customer',$1,'virtual_control'),('broker',$1,'virtual_settlement'),('broker',$1,'virtual_offset') ON CONFLICT DO NOTHING`,
        [command.currency]);
      }
      const customer = await activeCustomer(client, actor.id);
      const accountIds = [source, destination].filter((id): id is string => id !== null);
      await lockAccounts(client, customer, accountIds, command.currency);
      if (source) {
        const positions = await client.query("SELECT 1 FROM vexel.execution_positions WHERE account_id=$1 AND remaining_lots<>0 LIMIT 1", [source]);
        if (positions.rowCount) throw new ConflictException("Cash out is unavailable with open positions");
        if (command.kind==="withdrawal" && !command.paymentId) await requireWithdrawalIdentity(client,actor.id);
        const { rows: [funds] } = await client.query<{ sufficient: boolean }>(
          `SELECT b.balance-coalesce(r.reserved,0)+coalesce((
            SELECT w.reserved_amount FROM vexel.crypto_withdrawal_settlements s
            JOIN vexel.crypto_withdrawals w ON w.id=s.withdrawal_id WHERE s.payment_id=$3 AND w.account_id=$1
              AND NOT EXISTS (SELECT 1 FROM vexel.payment_consumptions c WHERE c.payment_id=s.payment_id)
          ),0) >= $2::numeric AS sufficient FROM vexel.effective_account_balances b
          LEFT JOIN vexel.crypto_reserved_balances r USING(account_id) WHERE b.account_id=$1`, [source, amount, command.paymentId ?? null],
        );
        if (!funds?.sufficient) throw new ConflictException("Insufficient virtual funds");
      }
      const { rows: [operation] } = await client.query<Operation>(`
        INSERT INTO vexel.operations (id,kind,actor_id,source_id,destination_id,currency,amount,request_key,fingerprint,correlation_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${properties}
      `, [randomUUID(), command.kind, actor.id, source, destination, command.currency, amount, requestKey, fingerprint, correlation]);
      await postEntityCash(client,operation,command.paymentId);
      const customerDebit = source ? await this.liability(client, source) : await this.control(client, "customer", "virtual_control", command.currency);
      const customerCredit = destination ? await this.liability(client, destination) : await this.control(client, "customer", "virtual_control", command.currency);
      await this.journal(client, operation, "customer", customerDebit, customerCredit);
      if (command.kind !== "transfer") {
        const settlement = await this.control(client, "broker", "virtual_settlement", command.currency);
        const offset = await this.control(client, "broker", "virtual_offset", command.currency);
        const [debit, credit] = command.kind === "deposit" ? [settlement, offset] : [offset, settlement];
        await this.journal(client, operation, "broker", debit, credit);
      }
      await audit(client, actor.id, `financial.${command.kind}`, "operation", operation.id, correlation, { amount, currency: command.currency, source, destination });
      return receipt(operation);
    });
  }

  private async liability(client: PoolClient, account: string) {
    const { rows: [entry] } = await client.query<{ id: string }>("SELECT id FROM vexel.ledger_accounts WHERE trading_account_id=$1", [account]);
    return entry.id;
  }

  private async control(client: PoolClient, book: string, code: string, currency: string) {
    const { rows: [entry] } = await client.query<{ id: string }>(
      "SELECT id FROM vexel.ledger_accounts WHERE book=$1 AND code=$2 AND currency=$3", [book, code, currency],
    );
    return entry.id;
  }

  private async journal(client: PoolClient, operation: Operation, book: "customer" | "broker", debit: string, credit: string) {
    const id = randomUUID();
    await client.query("INSERT INTO vexel.journals (id,operation_id,book,currency) VALUES ($1,$2,$3,$4)", [id, operation.id, book, operation.currency]);
    await client.query(`
      INSERT INTO vexel.ledger_entries (journal_id,line_no,ledger_account_id,book,currency,side,amount)
      VALUES ($1,1,$2,$4,$5,'debit',$6),($1,2,$3,$4,$5,'credit',$6)
    `, [id, debit, credit, book, operation.currency, operation.amount]);
  }

  async history({ actor }: ApiContext, id: string, before?: string) {
    const account = await this.db.pool.query(
      "SELECT a.id FROM vexel.trading_accounts a JOIN vexel.customers c ON c.id=a.customer_id WHERE a.id=$1 AND c.user_id=$2", [id, actor.id],
    );
    if (!account.rowCount) throw new NotFoundException("Account not found");
    const { rows } = await this.db.pool.query<Operation>(
      `SELECT ${properties} FROM vexel.operations
       WHERE (source_id=$1 OR destination_id=$1) AND ($2::uuid IS NULL OR (created_at,id) < (
         SELECT created_at,id FROM vexel.operations WHERE id=$2 AND (source_id=$1 OR destination_id=$1)))
       ORDER BY created_at DESC,id DESC LIMIT 101`, [id, before ?? null],
    );
    const page = rows.slice(0, 100);
    return { mode: "demo", operations: page.map(receipt), nextCursor: rows.length > 100 ? page.at(-1)?.id : null };
  }

  async request({ actor }: ApiContext, key: string) {
    if (!keyPattern.test(key)) throw new BadRequestException("Invalid request key");
    const { rows: [operation] } = await this.db.pool.query<Operation>(
      `SELECT ${properties} FROM vexel.operations WHERE actor_id=$1 AND request_key=$2`, [actor.id, key],
    );
    if (!operation) throw new NotFoundException("Operation not found");
    return receipt(operation);
  }

  async lookup({ actor }: ApiContext, id: string) {
    const { rows: [operation] } = await this.db.pool.query<Operation>(
      `SELECT ${properties} FROM vexel.operations WHERE id=$1 AND actor_id=$2`, [id, actor.id],
    );
    if (!operation) throw new NotFoundException("Operation not found");
    return receipt(operation);
  }
}
