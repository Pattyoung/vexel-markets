import { BadRequestException, Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, Query } from "@nestjs/common";
import { IsIn, IsISO8601, IsOptional, IsUUID, Matches } from "class-validator";
import { Roles } from "../auth";
import { Context, type ApiContext } from "../context";
import { decimalPattern } from "../market/pricing";
import { TradeAutomation } from "./automation";
import type { InstructionKind } from "./triggers";

const uuid=new ParseUUIDPipe({version:"4"});
class TermsInput {
  @IsUUID("4") instrumentId!:string;
  @IsOptional() @IsUUID("4") positionId?:string;
  @IsIn(["limit","stop","stop_limit","protection"]) kind!:InstructionKind;
  @IsIn(["buy","sell"]) side!:"buy"|"sell";
  @IsOptional() @Matches(decimalPattern) lots?:string;
  @IsOptional() @Matches(decimalPattern) trigger?:string;
  @IsOptional() @Matches(decimalPattern) limit?:string;
  @IsOptional() @IsISO8601({strict:true}) expiresAt?:string;
  @IsOptional() @Matches(decimalPattern) stopLoss?:string;
  @IsOptional() @Matches(decimalPattern) takeProfit?:string;
  @IsOptional() @Matches(decimalPattern) trail?:string;
}
class RevisionInput { @Matches(/^\d{1,19}$/) revision!:string; }
class AmendmentInput extends TermsInput { @Matches(/^\d{1,19}$/) revision!:string; }

@Roles("customer")
@Controller("accounts/:account/automation")
export class TradeAutomationController {
  constructor(private readonly automation:TradeAutomation) {}

  @Get()
  history(@Context() ctx:ApiContext,@Param("account",uuid) account:string) {
    return this.automation.history(ctx.actor.id,account);
  }

  @Post()
  place(@Context() ctx:ApiContext,@Param("account",uuid) account:string,@Headers("idempotency-key") key:string|undefined,
    @Body() input:TermsInput) {
    return this.automation.change(ctx,account,key,input);
  }

  @Post(":id/amend")
  amend(@Context() ctx:ApiContext,@Param("account",uuid) account:string,@Param("id",uuid) id:string,
    @Headers("idempotency-key") key:string|undefined,@Body() input:AmendmentInput) {
    const {revision,...terms}=input;
    return this.automation.change(ctx,account,key,terms,id,revision);
  }

  @Post(":id/cancel")
  cancel(@Context() ctx:ApiContext,@Param("account",uuid) account:string,@Param("id",uuid) id:string,
    @Headers("idempotency-key") key:string|undefined,@Body() input:RevisionInput) {
    return this.automation.change(ctx,account,key,undefined,id,input.revision);
  }
}

@Roles("operations","auditor")
@Controller("admin/trade-automation")
export class TradeAutomationOperations {
  constructor(private readonly automation:TradeAutomation) {}
  @Get() history() { return this.automation.history(); }

  @Get("events/:stream/:subject")
  eventHistory(@Param("stream") stream:string,@Param("subject",uuid) subject:string,@Query("after") after="0") {
    if ((stream!=="market" && stream!=="account") || !/^\d{1,19}$/.test(after) || BigInt(after)>9223372036854775807n) {
      throw new BadRequestException("Invalid event stream or sequence");
    }
    return this.automation.eventHistory(stream,subject,after);
  }
}
