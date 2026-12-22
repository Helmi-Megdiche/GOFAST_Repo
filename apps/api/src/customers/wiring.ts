import type { AppOptions } from "../app.module.ts";
import { Keys } from "../auth/crypto.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import type { Db } from "../db/index.ts";
import { CustomersController } from "./customers.controller.ts";
import { CustomersRepo } from "./customers.repo.ts";
import { CustomersService } from "./customers.service.ts";
import { RecordsController } from "./records.controller.ts";
import { RecordsRepo } from "./records.repo.ts";
import { RecordsService } from "./records.service.ts";

/** The customers of the HTTP app: the lookup of the phone order (GH-221, P2a) and the records of the back-office (BOR7, BO-10). */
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
    controllers: [CustomersController, RecordsController],
    providers: [
      { provide: CustomersService, useValue: service },
      {
        provide: RecordsService,
        useValue: new RecordsService({ port: new RecordsRepo(deps.db) }),
      },
    ],
  };
}
