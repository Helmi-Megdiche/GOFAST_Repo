import type { AppOptions } from "../app.module.ts";
import { Keys } from "../auth/crypto.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import type { Db } from "../db/index.ts";
import { PricingController } from "./pricing.controller.ts";
import { PricingRepo } from "./pricing.repo.ts";
import { PRICING_LIMITS, PricingService } from "./pricing.service.ts";
import { SimulationController } from "./simulation.controller.ts";
import { SimulationRepo } from "./simulation.repo.ts";
import { SimulationService } from "./simulation.service.ts";
import { SurchargesController } from "./surcharges.controller.ts";
import { SurchargesService } from "./surcharges.service.ts";

/** What issue #10 adds to the HTTP app: the pricing controller and its service. */
export function pricingOptions(deps: {
  db: Db;
  redis: Redis;
  authSecret: string;
  /** PRICING_LIMIT_PER_MINUTE; the default is the old 120. */
  limitPerMinute?: number;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  const repo = new PricingRepo(deps.db);
  const service = new PricingService({
    store: repo as never,
    keys: new Keys(deps.authSecret),
    limiter: new RateLimiter(deps.redis),
    limit:
      deps.limitPerMinute === undefined
        ? undefined
        : { limit: deps.limitPerMinute, windowMs: PRICING_LIMITS.perIp.windowMs },
    now: deps.now,
  });
  return {
    controllers: [PricingController, SurchargesController, SimulationController],
    providers: [
      { provide: PricingService, useValue: service },
      {
        provide: SimulationService,
        useValue: new SimulationService({
          port: new SimulationRepo(deps.db, repo),
          pricing: service,
          now: deps.now,
        }),
      },
      { provide: SurchargesService, useValue: new SurchargesService(deps) },
    ],
  };
}

/** Merges the options of several modules into the one the app takes. */
export function mergeOptions(
  ...parts: Pick<AppOptions, "controllers" | "providers">[]
): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: parts.flatMap((p) => p.controllers ?? []),
    providers: parts.flatMap((p) => p.providers ?? []),
  };
}
