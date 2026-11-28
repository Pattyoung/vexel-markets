import { Controller, Get, Param, ParseUUIDPipe, Query } from "@nestjs/common";
import { Roles } from "../auth";
import { DealingBook } from "./book";

@Roles("operations", "finance", "auditor")
@Controller("admin/dealing")
export class DealingController {
  constructor(private readonly book: DealingBook) {}

  @Get("exposure")
  exposure(
    @Query("instrumentId", new ParseUUIDPipe({ version: "4", optional: true })) instrument?: string,
    @Query("customerId", new ParseUUIDPipe({ version: "4", optional: true })) customer?: string,
  ) {
    return this.book.report(instrument, customer);
  }

  @Get("instruments/:instrumentId/positions")
  positions(@Param("instrumentId", new ParseUUIDPipe({ version: "4" })) instrument: string) {
    return this.book.positions(instrument);
  }

  @Get("instruments/:instrumentId/history")
  history(@Param("instrumentId", new ParseUUIDPipe({ version: "4" })) instrument: string) {
    return this.book.history(instrument);
  }
}
