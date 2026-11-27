import { randomUUID } from "node:crypto";
import { createParamDecorator, type ExecutionContext } from "@nestjs/common";
import type { Request, Response, NextFunction } from "express";
import type { Role } from "./dto";

export type Actor = { id: string; role: Role; tokenHash: string };
export type ApiContext = { actor: Actor; correlation: string };
export type ApiRequest = Request & ApiContext;

export function requestContext(req: Request, res: Response, next: NextFunction) {
  const correlation = randomUUID();
  (req as ApiRequest).correlation = correlation;
  res.setHeader("X-Correlation-Id", correlation);
  res.setHeader("Cache-Control", "no-store");
  next();
}

export const Context = createParamDecorator((_data: unknown, context: ExecutionContext): ApiContext => {
  const { actor, correlation } = context.switchToHttp().getRequest<ApiRequest>();
  return { actor, correlation };
});

export const Correlation = createParamDecorator((_data: unknown, context: ExecutionContext): string =>
  context.switchToHttp().getRequest<ApiRequest>().correlation,
);
