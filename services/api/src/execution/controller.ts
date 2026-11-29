import { Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, Query } from "@nestjs/common";
import { Roles } from "../auth";
import { Context, type ApiContext } from "../context";
import { OrderAdmission, OrderDto } from "./admission";

const uuid = new ParseUUIDPipe({ version: "4" });

@Roles("customer")
@Controller("accounts/:accountId")
export class OrderController {
  constructor(private readonly orders: OrderAdmission) {}

  @Get("positions")
  positions(@Context() ctx: ApiContext, @Param("accountId", uuid) account: string) {
    return this.orders.positions(ctx, account);
  }

  @Post("orders")
  submit(@Context() ctx: ApiContext, @Param("accountId", uuid) account: string,
    @Headers("idempotency-key") key: string | undefined, @Body() input: OrderDto) {
    return this.orders.submit(ctx, account, key, input);
  }

  @Get("requotes")
  requotes(@Context() ctx: ApiContext,@Param("accountId",uuid) account: string) { return this.orders.requotes(ctx,account); }

  @Post("requotes/:offerId/accept")
  accept(@Context() ctx: ApiContext,@Param("accountId",uuid) account: string,@Param("offerId",uuid) offer: string,
    @Headers("idempotency-key") key: string | undefined) { return this.orders.respond(ctx,account,offer,key,true); }

  @Post("requotes/:offerId/reject")
  reject(@Context() ctx: ApiContext,@Param("accountId",uuid) account: string,@Param("offerId",uuid) offer: string) {
    return this.orders.respond(ctx,account,offer,undefined,false);
  }

  @Get("orders")
  history(@Context() ctx: ApiContext, @Param("accountId", uuid) account: string,
    @Query("before", new ParseUUIDPipe({ version: "4", optional: true })) before?: string) {
    return this.orders.history(ctx, account, before);
  }

  @Get("order-requests/:key")
  lookup(@Context() ctx: ApiContext, @Param("accountId", uuid) account: string, @Param("key") key: string) {
    return this.orders.lookup(ctx, account, key);
  }
}

@Roles("operations", "auditor")
@Controller("admin/orders")
export class AdminOrdersController {
  constructor(private readonly orders: OrderAdmission) {}

  @Get()
  recent() { return this.orders.recent(); }
}
