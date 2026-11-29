import { Body, ConflictException, Controller, Get, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, BadRequestException } from "@nestjs/common";
import { IsIn, IsISO8601, IsObject, IsString, Length } from "class-validator";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { Roles } from "../auth";
import { Context, type ApiContext } from "../context";
import { audit, Database, lockActor } from "../database";

const kinds = ["specification", "entitlement", "execution", "risk"] as const;
type Kind = typeof kinds[number];
type Version = { id: string; kind: Kind; terms: Record<string, unknown>; effective_to: Date };
export type Authority = Record<Kind, Version>;
const uuid = new ParseUUIDPipe({ version: "4" });

class Proposal {
  @IsIn(kinds) kind!: Kind;
  @IsObject() terms!: Record<string, unknown>;
  @IsISO8601({ strict: true }) effectiveFrom!: string;
  @IsISO8601({ strict: true }) effectiveTo!: string;
}
class Reason {
  @IsString() @Length(5, 500) reason!: string;
}

export async function effectiveAuthority(client: PoolClient, instrument: string): Promise<Authority | undefined> {
  const { rows } = await client.query<Version>(
    `SELECT id,kind,terms,effective_to FROM vexel.effective_trading_versions
     WHERE instrument_id=$1 AND (kind NOT IN ('execution','risk') OR coalesce(terms->>'environment','demo')='demo')`, [instrument]);
  if (rows.length !== kinds.length) return undefined;
  return Object.fromEntries(rows.map(row => [row.kind, row])) as Authority;
}

@Injectable()
export class TradingAuthority {
  constructor(private readonly db: Database) {}

  async propose(ctx: ApiContext, instrument: string, input: Proposal) {
    const zoned = /T.*(?:Z|[+-]\d{2}:\d{2})$/;
    if (!zoned.test(input.effectiveFrom) || !zoned.test(input.effectiveTo)
        || !(Date.parse(input.effectiveFrom) < Date.parse(input.effectiveTo))) {
      throw new BadRequestException("Use an increasing, timezone-qualified effective window");
    }
    return this.db.transaction(async client => {
      await lockActor(client, ctx.actor);
      if (!(await client.query("SELECT id FROM vexel.instruments WHERE id=$1 FOR SHARE", [instrument])).rowCount) {
        throw new NotFoundException("Instrument not found");
      }
      const id = randomUUID();
      await client.query(`INSERT INTO vexel.trading_versions
        (id,instrument_id,kind,terms,effective_from,effective_to,proposed_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, instrument, input.kind, input.terms, input.effectiveFrom, input.effectiveTo, ctx.actor.id]);
      await audit(client, ctx.actor.id, "trading_version.proposed", "trading_version", id, ctx.correlation, { instrument, kind: input.kind });
      return { id, status: "proposed", mode: "demo" };
    });
  }

  async transition(ctx: ApiContext, id: string, event: "reviewed" | "activated" | "retired", reason: string) {
    try {
      return await this.db.transaction(async client => {
        await lockActor(client, ctx.actor);
        const { rows: [version] } = await client.query(`SELECT v.* FROM vexel.trading_versions v
          JOIN vexel.instruments i ON i.id=v.instrument_id WHERE v.id=$1 FOR UPDATE OF i`, [id]);
        if (!version) throw new NotFoundException("Trading version not found");
        if (event === "reviewed") {
          await client.query("INSERT INTO vexel.trading_version_reviews (version_id,reviewer,reason) VALUES ($1,$2,$3)", [id, ctx.actor.id, reason]);
        } else if (event === "activated") {
          await client.query(`INSERT INTO vexel.trading_version_activations (version_id,instrument_id,kind,effective_window,activated_by)
            VALUES ($1,$2,$3,tstzrange($4,$5,'[)'),$6)`,
          [id, version.instrument_id, version.kind, version.effective_from, version.effective_to, ctx.actor.id]);
        } else {
          await client.query("INSERT INTO vexel.trading_version_retirements (version_id,retired_by) VALUES ($1,$2)", [id, ctx.actor.id]);
        }
        await audit(client, ctx.actor.id, `trading_version.${event}`, "trading_version", id, ctx.correlation, { reason });
        return { id, status: event, mode: "demo" };
      });
    } catch (error) {
      if (["23505", "23503", "23P01", "P0001"].includes((error as { code?: string }).code ?? "")) {
        throw new ConflictException("The transition conflicts with version history or separation of duties");
      }
      throw error;
    }
  }

  async history(instrument: string) {
    const { rows } = await this.db.pool.query(`SELECT v.*,to_jsonb(r) AS review,to_jsonb(a) AS activation,to_jsonb(t) AS retirement
      FROM vexel.trading_versions v LEFT JOIN vexel.trading_version_reviews r ON r.version_id=v.id
      LEFT JOIN vexel.trading_version_activations a ON a.version_id=v.id LEFT JOIN vexel.trading_version_retirements t ON t.version_id=v.id
      WHERE v.instrument_id=$1 ORDER BY v.created_at DESC,v.id DESC LIMIT 100`, [instrument]);
    return { versions: rows, mode: "demo" };
  }
}

@Controller("admin/trading-authority")
export class TradingAuthorityController {
  constructor(private readonly authority: TradingAuthority) {}

  @Roles("catalog","operations","finance","auditor")
  @Get("instruments/:instrument")
  history(@Param("instrument", uuid) instrument: string) { return this.authority.history(instrument); }

  @Roles("catalog")
  @Post("instruments/:instrument")
  propose(@Context() ctx: ApiContext, @Param("instrument", uuid) instrument: string, @Body() input: Proposal) {
    return this.authority.propose(ctx,instrument,input);
  }

  @Roles("finance")
  @Post("versions/:id/review")
  review(@Context() ctx: ApiContext, @Param("id", uuid) id: string, @Body() input: Reason) {
    return this.authority.transition(ctx,id,"reviewed",input.reason);
  }

  @Roles("operations")
  @Post("versions/:id/activate")
  activate(@Context() ctx: ApiContext, @Param("id", uuid) id: string, @Body() input: Reason) {
    return this.authority.transition(ctx,id,"activated",input.reason);
  }

  @Roles("operations")
  @Post("versions/:id/retire")
  retire(@Context() ctx: ApiContext, @Param("id", uuid) id: string, @Body() input: Reason) {
    return this.authority.transition(ctx,id,"retired",input.reason);
  }
}
