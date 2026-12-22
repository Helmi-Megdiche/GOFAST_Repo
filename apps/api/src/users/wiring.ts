import type { AppOptions } from "../app.module.ts";
import { LIMITS } from "../auth/auth.service.ts";
import { Keys } from "../auth/crypto.ts";
import { ipKey } from "../auth/ip.ts";
import { Passwords } from "../auth/password.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import type { Db } from "../db/index.ts";
import { PROVISIONAL } from "../provisional.ts";
import { UsersController } from "./users.controller.ts";
import { UsersRepo } from "./users.repo.ts";
import { UsersService } from "./users.service.ts";

/** ADM5 (DR33, DR34, CC3): the staff accounts, their role changes and the invitation. */
export function usersOptions(deps: {
  db: Db;
  redis: Redis;
  authSecret: string;
  totpKey: Buffer;
  passwords?: Passwords;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  const keys = new Keys(deps.authSecret);
  const limiter = new RateLimiter(deps.redis);
  return {
    controllers: [UsersController],
    providers: [
      {
        provide: UsersService,
        useValue: new UsersService({
          port: new UsersRepo(deps.db),
          sessions: new SessionStore(deps.redis),
          // An account id is not personal data, so the key needs no hash (RV-18); the IP is hashed.
          inviteLimit: (actor, at) => {
            const { limit, windowMs } = PROVISIONAL.staffInvitationsPerAdmin;
            return limiter.slide(`rl:staff-invite:${actor.userId}`, limit, windowMs, at.getTime());
          },
          ipLimit: (ip) => {
            const { limit, windowMs } = LIMITS.invitationPerIp;
            return limiter.hit(
              `rl:invitation-ip:${keys.mac("invitation-ip", ipKey(ip))}`,
              limit,
              windowMs,
            );
          },
          passwords: deps.passwords ?? new Passwords(),
          totpKey: deps.totpKey,
          now: deps.now,
        }),
      },
    ],
  };
}
