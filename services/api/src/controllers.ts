import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { AccountsService } from "./accounts";
import { AdminService } from "./admin";
import { AuthService, Public, Roles } from "./auth";
import { Context, Correlation, type ApiContext } from "./context";
import { AccountDto, AccountStatusDto, PasswordDto, PaymentAmountDto, CustomerStatusDto, InstrumentDto, ListingDto, LoginDto, ProfileDto, RegisterDto, TransferDto, UserStatusDto } from "./dto";
import { LedgerService } from "./ledger";

const uuid = new ParseUUIDPipe({ version: "4" });

@Controller()
export class IdentityController {
  constructor(private readonly auth: AuthService) {}

  @Public() @Throttle({ default: { limit: 8, ttl: 60_000 } }) @Post("onboarding/registrations")
  register(@Body() input: RegisterDto, @Correlation() correlation: string) { return this.auth.register(input, correlation); }

  @Public() @Throttle({ default: { limit: 8, ttl: 60_000 } }) @HttpCode(200) @Post("auth/login")
  login(@Body() input: LoginDto, @Correlation() correlation: string) { return this.auth.login(input, correlation); }

  @Roles("customer", "operations", "finance", "catalog", "auditor") @HttpCode(200) @Post("auth/logout")
  logout(@Context() context: ApiContext) { return this.auth.logout(context); }

  @Roles("customer", "operations", "finance", "catalog", "auditor") @Get("me")
  profile(@Context() context: ApiContext) { return this.auth.profile(context); }

  @Roles("customer") @Patch("me")
  updateProfile(@Context() context: ApiContext, @Body() input: ProfileDto) { return this.auth.updateProfile(context, input); }

  @Roles("customer") @Throttle({ default: { limit: 8, ttl: 60_000 } }) @Post("auth/change-password")
  changePassword(@Context() context:ApiContext,@Body() input:PasswordDto) { return this.auth.changePassword(context,input); }
}

@Roles("customer")
@Controller()
export class CustomerController {
  constructor(private readonly accounts: AccountsService, private readonly ledger: LedgerService, private readonly admin: AdminService) {}

  @Get("accounts")
  list(@Context() context: ApiContext) { return this.accounts.list(context); }

  @Get("account-options")
  options() { return this.accounts.options(); }

  @Post("accounts")
  create(@Context() context: ApiContext, @Body() input: AccountDto) { return this.accounts.create(context, input); }

  @Get("accounts/:id")
  balance(@Context() context: ApiContext, @Param("id", uuid) id: string) { return this.accounts.balance(context, id); }

  @Get("accounts/:id/transactions")
  history(@Context() context: ApiContext, @Param("id", uuid) id: string, @Query("before", new ParseUUIDPipe({ version: "4", optional: true })) before?: string) { return this.ledger.history(context, id, before); }

  @Get("transactions/requests/:key")
  request(@Context() context: ApiContext, @Param("key") key: string) { return this.ledger.request(context, key); }

  @Get("transactions/:id")
  transaction(@Context() context: ApiContext, @Param("id", uuid) id: string) { return this.ledger.lookup(context, id); }

  @Post("accounts/:id/deposits")
  deposit(@Context() context: ApiContext, @Param("id", uuid) id: string, @Headers("idempotency-key") key: string | undefined, @Body() input: PaymentAmountDto) {
    return this.ledger.post(context, key, { ...input, kind: "deposit", destinationId: id });
  }

  @Post("accounts/:id/withdrawals")
  withdraw(@Context() context: ApiContext, @Param("id", uuid) id: string, @Headers("idempotency-key") key: string | undefined, @Body() input: PaymentAmountDto) {
    return this.ledger.post(context, key, { ...input, kind: "withdrawal", sourceId: id });
  }

  @Post("transfers")
  transfer(@Context() context: ApiContext, @Headers("idempotency-key") key: string | undefined, @Body() input: TransferDto) {
    return this.ledger.post(context, key, { ...input, kind: "transfer" });
  }

  @Get("instruments")
  instruments() { return this.admin.instruments(true); }
}

@Controller("admin")
export class AdminController {
  constructor(private readonly admin: AdminService) {}

  @Roles("operations") @Get("users")
  users() { return this.admin.users(); }

  @Roles("operations") @Get("customers")
  customers(@Query("search") search?:string,@Query("before",new ParseUUIDPipe({version:"4",optional:true})) before?:string) {
    return this.admin.customers(typeof search==="string" ? search.trim().slice(0,120) : "",before);
  }

  @Roles("operations") @Get("accounts")
  accounts() { return this.admin.accounts(); }

  @Roles("operations") @Patch("users/:id/status")
  userStatus(@Context() context: ApiContext, @Param("id", uuid) id: string, @Body() input: UserStatusDto) { return this.admin.status(context, "user", id, input); }

  @Roles("operations") @Patch("customers/:id/status")
  customerStatus(@Context() context: ApiContext, @Param("id", uuid) id: string, @Body() input: CustomerStatusDto) { return this.admin.status(context, "customer", id, input); }

  @Roles("operations") @Patch("accounts/:id/status")
  accountStatus(@Context() context: ApiContext, @Param("id", uuid) id: string, @Body() input: AccountStatusDto) { return this.admin.status(context, "account", id, input); }

  @Roles("catalog") @Get("instruments")
  instruments() { return this.admin.instruments(false); }

  @Roles("catalog") @Post("instruments")
  createInstrument(@Context() context: ApiContext, @Body() input: InstrumentDto) { return this.admin.createInstrument(context, input); }

  @Roles("catalog") @Patch("instruments/:id/listing")
  listing(@Context() context: ApiContext, @Param("id", uuid) id: string, @Body() input: ListingDto) { return this.admin.listing(context, id, input); }

  @Roles("auditor") @Get("audit-events")
  auditEvents() { return this.admin.auditEvents(); }

  @Roles("finance", "auditor") @Get("reconciliation")
  reconcile() { return this.admin.reconcile(); }

  @Roles("finance", "auditor") @Get("operations")
  operations() { return this.admin.operations(); }

  @Roles("finance", "auditor") @Get("operations/:id/journals")
  journals(@Param("id", uuid) id: string) { return this.admin.journals(id); }
}

@Controller()
export class HealthController {
  @Public() @Get("health")
  health() { return { status: "ok", mode: "demo" }; }
}
