import "reflect-metadata";
import { Module, ValidationPipe } from "@nestjs/common";
import { APP_GUARD, NestFactory } from "@nestjs/core";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import { AccountsService } from "./accounts";
import { AdminService } from "./admin";
import { AccessGuard, AuthService } from "./auth";
import { AdminController, CustomerController, HealthController, IdentityController } from "./controllers";
import { requestContext } from "./context";
import { Database } from "./database";
import { LedgerService } from "./ledger";

@Module({
  imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }])],
  controllers: [IdentityController, CustomerController, AdminController, HealthController],
  providers: [
    Database, AuthService, AccountsService, LedgerService, AdminService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: AccessGuard },
  ],
})
class AppModule {}

export async function createApp() {
  if (process.env.TRADING_MODE !== "demo") throw new Error("TRADING_MODE must be demo");
  const app = await NestFactory.create(AppModule, { logger: ["error", "warn"], abortOnError: false });
  app.getHttpAdapter().getInstance().disable("x-powered-by");
  app.use(requestContext);
  app.setGlobalPrefix("v1");
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true, validationError: { target: false, value: false } }));
  app.enableShutdownHooks();
  return app;
}
