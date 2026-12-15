import type { AppOptions } from "../app.module.ts";
import { Keys } from "../auth/crypto.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import type { Db } from "../db/index.ts";
import { CustomersController } from "./customers.controller.ts";
import { CustomersRepo } from "./customers.repo.ts";
import { CustomersService } from "./customers.service.ts";

/** What GH-221 (P2a) adds to the HTTP app: the customer lookup of the phone order. */
export function customersOptions(deps: {
  db: Db;
  redis: Redis;
  authSecret: string;
}): Pick<AppOptions, "controllers" | "providers"> {
  const service = new CustomersService({
    port: new CustomersRepo(deps.db),
    keys: new Keys(deps.authSecret),
    limiter: new RateLimiter(deps.redis),
  });
  return {
    controllers: [CustomersController],
    providers: [{ provide: CustomersService, useValue: service }],
  };
}
