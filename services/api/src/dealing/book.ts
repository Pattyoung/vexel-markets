import { Injectable } from "@nestjs/common";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { Database } from "../database";

export interface ExecutionAllocation {
  executionId: string;
  allocationNo: number;
  positionId: string;
  version: number;
  accountId: string;
  instrumentId: string;
  quoteId: string;
  contractVersion: string;
  deltaLots: string;
  positionLots: string;
}

function atoms(value: string) {
  if (!/^-?(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,10})?$/.test(value)) throw new Error("Invalid signed lot amount");
  const [whole, fraction = ""] = value.replace(/^-/, "").split(".");
  const magnitude = BigInt(whole) * 10_000_000_000n + BigInt(fraction.padEnd(10, "0"));
  return value.startsWith("-") ? -magnitude : magnitude;
}

type Position = { positionId: string; version: number; accountId: string; instrumentId: string; contractVersion: string; positionLots: string };
type Allocation = Omit<ExecutionAllocation, "positionLots">;

function positionKey(p: Position) {
  return JSON.stringify([p.positionId, p.version, p.accountId, p.instrumentId, p.contractVersion, String(atoms(p.positionLots))]);
}

function allocationKey(a: Allocation) {
  return JSON.stringify([a.executionId, a.allocationNo, a.positionId, a.version, a.accountId, a.instrumentId, a.quoteId, a.contractVersion, String(atoms(a.deltaLots))]);
}

// Compare dealing facts with independently exported execution allocations and position snapshots.
export function reconcileBook(dealing: ExecutionAllocation[], executions: Allocation[], positions: Position[]) {
  const difference = (actual: string[], expected: string[]) => {
    const counts = new Map<string, number>();
    for (const key of actual) counts.set(key, (counts.get(key) ?? 0) + 1);
    for (const key of expected) counts.set(key, (counts.get(key) ?? 0) - 1);
    return [...counts].filter(([, count]) => count !== 0).map(([key, count]) => ({ key, count }));
  };
  const latest = new Map<string, ExecutionAllocation>();
  for (const entry of dealing) {
    if ((latest.get(entry.positionId)?.version ?? 0) < entry.version) latest.set(entry.positionId, entry);
  }
  const allocationBreaks = difference(dealing.map(allocationKey), executions.map(allocationKey));
  const positionBreaks = difference(
    [...latest.values()].filter(p => atoms(p.positionLots) !== 0n).map(positionKey),
    positions.filter(p => atoms(p.positionLots) !== 0n).map(positionKey),
  );
  return { reconciled: allocationBreaks.length === 0 && positionBreaks.length === 0, allocationBreaks, positionBreaks };
}

@Injectable()
export class DealingBook {
  constructor(private readonly db: Database) {}

  // Internal execution writer only. Use the same transaction as the authoritative allocation.
  async record(client: PoolClient, input: ExecutionAllocation) {
    const { executionId, allocationNo, positionId, version, accountId, instrumentId, quoteId, contractVersion, deltaLots, positionLots } = input;
    const delta = atoms(deltaLots);
    const ending = atoms(positionLots);
    if (!Number.isSafeInteger(version) || version < 1 || !Number.isSafeInteger(allocationNo) || allocationNo < 1 || delta === 0n) {
      throw new Error("Invalid execution allocation");
    }
    // Serialize replays by execution, then serialize position versions.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,16711))", [executionId]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,16712))", [positionId]);
    const fingerprint = createHash("sha256").update(JSON.stringify([allocationKey(input), positionKey(input)])).digest("hex");
    const prior = await client.query<{ fingerprint: string }>(
      "SELECT fingerprint FROM vexel.dealing_allocations WHERE execution_id=$1 AND allocation_no=$2", [executionId, allocationNo]);
    if (prior.rows[0]) {
      if (prior.rows[0].fingerprint !== fingerprint) throw new Error("Execution allocation replay conflicts with history");
      return;
    }
    const { rows: [position] } = await client.query(
      "SELECT * FROM vexel.dealing_positions WHERE position_id=$1", [positionId]);
    const previous = position ? atoms(position.position_lots) : 0n;
    if ((position?.position_version ?? 0) + 1 !== version || previous + delta !== ending ||
        (position && (position.account_id !== accountId || position.instrument_id !== instrumentId || position.contract_version !== contractVersion))) {
      throw new Error("Allocation does not reconcile with the prior position version");
    }
    const quote = await client.query("SELECT id FROM vexel.broker_quotes WHERE id=$1 AND instrument_id=$2", [quoteId, instrumentId]);
    if (!quote.rowCount) throw new Error("Execution quote does not match the instrument");
    await client.query(`INSERT INTO vexel.dealing_allocations
      (execution_id,allocation_no,position_id,position_version,account_id,instrument_id,quote_id,contract_version,delta_lots,position_lots,fingerprint)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [executionId, allocationNo, positionId, version, accountId, instrumentId, quoteId, contractVersion, deltaLots, positionLots, fingerprint]);
  }

  async report(instrument?: string, customer?: string) {
    const { rows } = await this.db.pool.query(`SELECT e.instrument_id AS "instrumentId",i.symbol,e.contract_version AS "contractVersion",
      e.customer_id AS "customerId",trim_scale(e.customer_long_lots)::text AS "customerLongLots",
      trim_scale(e.customer_short_lots)::text AS "customerShortLots",trim_scale(e.customer_net_lots)::text AS "customerNetLots",
      trim_scale(e.broker_net_lots)::text AS "brokerNetLots",trim_scale(e.gross_lots)::text AS "grossLots"
      FROM vexel.dealing_exposure e JOIN vexel.instruments i ON i.id=e.instrument_id
      WHERE ($1::uuid IS NULL OR e.instrument_id=$1) AND e.customer_id IS NOT DISTINCT FROM $2::uuid
      ORDER BY i.symbol,e.contract_version LIMIT 100`, [instrument ?? null, customer ?? null]);
    return { mode: "demo", rows, valuation: { status: "policy_unavailable", realized: null, unrealized: null } };
  }

  async positions(instrument: string) {
    const { rows } = await this.db.pool.query(`SELECT p.position_id AS "positionId", p.position_version AS version,
      p.account_id AS "accountId", a.customer_id AS "customerId",p.contract_version AS "contractVersion",
      trim_scale(p.position_lots)::text AS "customerLots",trim_scale(-p.position_lots)::text AS "brokerLots"
      FROM vexel.dealing_positions p JOIN vexel.trading_accounts a ON a.id=p.account_id
      WHERE p.instrument_id=$1 AND p.position_lots<>0 ORDER BY p.position_id LIMIT 100`, [instrument]);
    return { mode: "demo", instrumentId: instrument, rows };
  }

  async history(instrument: string) {
    const { rows } = await this.db.pool.query(`SELECT execution_id AS "executionId",allocation_no AS "allocationNo",
      position_id AS "positionId",position_version AS "positionVersion",account_id AS "accountId",
      contract_version AS "contractVersion",quote_id AS "quoteId",delta_lots::text AS "deltaLots",
      (-delta_lots)::text AS "brokerDeltaLots",position_lots::text AS "positionLots",recorded_at AS "recordedAt"
      FROM vexel.dealing_allocations WHERE instrument_id=$1 ORDER BY recorded_at DESC,execution_id,allocation_no LIMIT 100`, [instrument]);
    return { mode: "demo", instrumentId: instrument, rows };
  }
}
