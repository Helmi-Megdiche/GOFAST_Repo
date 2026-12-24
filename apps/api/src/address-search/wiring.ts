import type { AppOptions } from "../app.module.ts";
import { Keys } from "../auth/crypto.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import type { Db } from "../db/index.ts";
import { AddressSearchController } from "./address-search.controller.ts";
import { AddressSearchRepo } from "./repo.ts";
import { AddressSearchService } from "./service.ts";

/** CMD-02: the address search of the HTTP app. */
export function addressSearchOptions(deps: {
  db: Db;
  redis: Redis;
  authSecret: string;
  /** ADDRESS_SEARCH_URL; unset: the search is off. */
  url?: string;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  const service = new AddressSearchService({
    port: new AddressSearchRepo(deps.db),
    limiter: new RateLimiter(deps.redis),
    keys: new Keys(deps.authSecret),
    url: deps.url,
    now: deps.now,
  });
  return {
    controllers: [AddressSearchController],
    providers: [{ provide: AddressSearchService, useValue: service }],
  };
}
