import "reflect-metadata";
import { Module, ValidationPipe } from "@nestjs/common";
import { APP_GUARD, NestFactory } from "@nestjs/core";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import { ManualIdentityController } from "./manual-identity";
import { json, type RequestHandler } from "express";
import { AccountsService } from "./accounts";
import { AdminService } from "./admin";
import { AccessGuard, AuthService } from "./auth";
import { AdminController, CustomerController, HealthController, IdentityController } from "./controllers";
import { requestContext } from "./context";
import { Database } from "./database";
import { RoundingController } from "./rounding";
import { FinancingController, FinancingService } from "./financing";
import { FinanceController, FxIngestion } from "./finance-controller";
import { EntityAccountingController, PaymentEvidenceService } from "./entity-accounting";
import { LedgerService } from "./ledger";
import { TradeAutomation } from "./execution/automation";
import { TradeAutomationController, TradeAutomationOperations } from "./execution/automation-controller";
import { CryptoCustomerController, CryptoTreasuryController } from "./crypto/controller";
import { CryptoFunding } from "./crypto/funding";
import { CryptoWithdrawals } from "./crypto/withdrawals";

import { AdminOrdersController, OrderController } from "./execution/controller";
import { EXECUTION_POLICY, ExecutionWriter, type ExecutionPolicy } from "./execution/writer";
import { TradingAuthority, TradingAuthorityController } from "./execution/authority";
import { GovernedExecution } from "./execution/governed";
import { OrderAdmission } from "./execution/admission";
import { DealingBook } from "./dealing/book";
import { DealingController } from "./dealing/controller";
import { MarketController } from "./market/controller";
import { MarketRuntime } from "./market/runtime";
import { RiskController } from "./risk/controller";
import { MarketStore } from "./market/store";

@Module({
  imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }])],
  controllers: [ManualIdentityController, IdentityController, CustomerController, AdminController, HealthController, MarketController, OrderController, DealingController, RiskController, AdminOrdersController, TradingAuthorityController, FinanceController, FinancingController, RoundingController, EntityAccountingController, CryptoCustomerController, CryptoTreasuryController, TradeAutomationController, TradeAutomationOperations],
  providers: [
    Database, AuthService, AccountsService, LedgerService, AdminService, MarketStore, MarketRuntime, OrderAdmission, DealingBook, ExecutionWriter, TradingAuthority, GovernedExecution, FxIngestion, FinancingService, PaymentEvidenceService, CryptoFunding, CryptoWithdrawals, TradeAutomation,
    { provide: EXECUTION_POLICY, useExisting: GovernedExecution },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: AccessGuard },
  ],
})
class AppModule {}

export async function createApp(policy?: ExecutionPolicy) {
  if (process.env.TRADING_MODE !== "demo") throw new Error("TRADING_MODE must be demo");
  const app = await NestFactory.create(policy ? { module: AppModule, providers: [{ provide: EXECUTION_POLICY, useValue: policy }] } : AppModule, { logger: ["error", "warn"], abortOnError: false });
  app.getHttpAdapter().getInstance().disable("x-powered-by");
  const documentParser=json({limit:350000});
  const parseIdentityDocument:RequestHandler=(request,response,next)=>documentParser(request,response,next);
  app.use("/v1/identity/verification",parseIdentityDocument);
  app.use(requestContext);
  app.setGlobalPrefix("v1");
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true, validationError: { target: false, value: false } }));
  app.enableShutdownHooks();
  app.get(MarketRuntime).attach(app.getHttpServer());
  return app;
}
