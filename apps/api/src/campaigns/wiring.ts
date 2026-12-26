import type { AppOptions } from "../app.module.ts";
import { Keys } from "../auth/crypto.ts";
import { ipKey } from "../auth/ip.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import type { Db } from "../db/index.ts";
import { PROVISIONAL } from "../provisional.ts";
import { CampaignsController } from "./campaigns.controller.ts";
import { CampaignsRepo } from "./campaigns.repo.ts";
import { CampaignsService } from "./campaigns.service.ts";

/** BO-18: the campaigns of the staff and the public way out of a message. */
export function campaignsOptions(deps: {
  db: Db;
  redis: Redis;
  authSecret: string;
  emailDailyLimit: number;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  const keys = new Keys(deps.authSecret);
  const limiter = new RateLimiter(deps.redis);
  const perIp =
    (name: string, { limit, windowMs }: { limit: number; windowMs: number }) =>
    (ip: string) =>
      limiter.hit(`rl:${name}:${keys.mac(name, ipKey(ip))}`, limit, windowMs);
  return {
    controllers: [CampaignsController],
    providers: [
      {
        provide: CampaignsService,
        useValue: new CampaignsService({
          port: new CampaignsRepo(deps.db),
          emailDailyLimit: deps.emailDailyLimit,
          optOutLimit: perIp("offer-opt-out-ip", PROVISIONAL.offerOptOutPerIp),
          oneClickLimit: perIp("offer-one-click-ip", PROVISIONAL.offerOneClickPerIp),
          now: deps.now,
        }),
      },
    ],
  };
}
