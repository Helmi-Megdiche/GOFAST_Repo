import type { AppOptions } from "../app.module.ts";
import { Logger } from "@nestjs/common";
import { SessionStore } from "../auth/sessions.ts";
import type { Redis } from "../auth/redis.ts";
import type { Db } from "../db/index.ts";
import { MeController } from "./me.controller.ts";
import { MeRepo } from "./me.repo.ts";
import { MeService } from "./me.service.ts";

/** What GH-122 and GH-23 add to the HTTP app: the address book, the saved recipients, and closing the account. */
export function meOptions(deps: {
  db: Db;
  redis: Redis;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [MeController],
    providers: [
      {
        provide: MeService,
        useValue: new MeService({
          port: new MeRepo(deps.db),
          sessions: new SessionStore(
            deps.redis,
            deps.now ? () => deps.now!().getTime() : undefined,
          ),
          now: deps.now,
          warn: (message) => new Logger("me").warn(message),
        }),
      },
    ],
  };
}
