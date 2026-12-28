import type { AppOptions } from "../app.module.ts";
import { Keys } from "../auth/crypto.ts";
import { ipKey } from "../auth/ip.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  CLIENT_ERROR_LIMIT,
  type ClientErrorLimit,
  ClientErrorsController,
} from "./client-errors.controller.ts";

/** #32 (WC11): the public way in for the errors of the browsers and the apps. */
export function clientErrorsOptions(deps: {
  redis: Redis;
  authSecret: string;
}): Pick<AppOptions, "controllers" | "providers"> {
  const keys = new Keys(deps.authSecret);
  const limiter = new RateLimiter(deps.redis);
  const { limit, windowMs } = PROVISIONAL.clientErrorsPerIp;
  const perIp: ClientErrorLimit = (ip) =>
    limiter.hit(`rl:client-error-ip:${keys.mac("client-error-ip", ipKey(ip))}`, limit, windowMs);
  return {
    controllers: [ClientErrorsController],
    providers: [{ provide: CLIENT_ERROR_LIMIT, useValue: perIp }],
  };
}
