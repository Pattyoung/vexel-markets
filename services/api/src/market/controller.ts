import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from "@nestjs/common";
import { IsIn, IsInt, IsOptional, IsString, Length, Matches, Max, Min } from "class-validator";
import { Roles } from "../auth";
import { Context, type ApiContext } from "../context";
import { ReasonDto } from "../dto";
import { decimalPattern } from "./pricing";
import { MarketStore } from "./store";

const uuid = new ParseUUIDPipe({ version: "4" });

class ProposalDto {
  @IsOptional() @IsIn(["sourced-replay","kraken-spot"]) provider?:string;
  @IsString() @Length(1, 64) @Matches(/^[\x21-\x7e]+$/) providerSymbol!: string;
  @IsString() @Matches(decimalPattern) tick!: string;
  @IsInt() @Min(1) @Max(1000000) spreadTicks!: number;
  @IsOptional() @IsInt() @Min(1) @Max(1000000) maxSpreadTicks?: number;
  @IsInt() @Min(1) @Max(86400000) maxAgeMs!: number;
  @IsInt() @Min(0) @Max(86400000) futureSkewMs!: number;
  @IsInt() @Min(1) @Max(10000) maxMoveBps!: number;
  @IsInt() @Min(2) @Max(1000) recoveryTicks!: number;
}

@Controller()
export class MarketController {
  constructor(private readonly market: MarketStore) {}

  @Roles("customer", "catalog", "operations", "auditor") @Get("market/snapshot")
  async snapshot() { return { executionEnvironment:"demo", source: "per_instrument", instruments: await this.market.snapshot() }; }

  @Roles("catalog", "operations", "auditor") @Get("market/:id/history")
  async history(@Param("id", uuid) id: string) { return { mode: "demo", quotes: await this.market.history(id) }; }

  @Roles("catalog", "operations", "auditor") @Get("admin/market")
  monitor() { return this.market.admin(); }

  @Roles("catalog", "operations", "auditor") @Get("admin/market/quotes/:id")
  evidence(@Param("id", uuid) id: string) { return this.market.evidence(id); }

  @Roles("catalog") @Post("admin/market/instruments/:id/policies")
  propose(@Context() ctx: ApiContext, @Param("id", uuid) id: string, @Body() input: ProposalDto) { return this.market.propose(ctx, id, input); }

  @Roles("operations") @Post("admin/market/policies/:id/approval")
  approve(@Context() ctx: ApiContext, @Param("id", uuid) id: string, @Body() input: ReasonDto) { return this.market.approve(ctx, id, input.reason); }
}
