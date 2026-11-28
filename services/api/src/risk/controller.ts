import { Controller, Get, Param, ParseUUIDPipe, Query } from "@nestjs/common";
import { AccountsService } from "../accounts";
import { Roles } from "../auth";
import { Context, type ApiContext } from "../context";
import { DealingBook } from "../dealing/book";

@Controller()
export class RiskController {
  constructor(private readonly accounts: AccountsService, private readonly book: DealingBook) {}

  @Roles("customer")
  @Get("accounts/:id/risk")
  async customer(@Context() context: ApiContext, @Param("id", new ParseUUIDPipe({ version: "4" })) id: string) {
    const balance = await this.accounts.balance(context, id);
    return { ...balance, valuation: null, controls: "policy_unavailable" };
  }

  @Roles("operations", "finance", "auditor")
  @Get("admin/risk")
  async broker(
    @Query("instrumentId", new ParseUUIDPipe({ version: "4", optional: true })) instrument?: string,
    @Query("customerId", new ParseUUIDPipe({ version: "4", optional: true })) customer?: string,
  ) {
    const book = await this.book.report(instrument, customer);
    return { ...book, controls: "policy_unavailable", capitalRelativeExposure: null, stress: null };
  }
}
