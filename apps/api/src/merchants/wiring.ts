import type { AppOptions } from "../app.module.ts";
import type { Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import type { Db } from "../db/index.ts";
import { ContractsController } from "./contracts.controller.ts";
import { ContractsRepo } from "./contracts.repo.ts";
import { ContractsService } from "./contracts.service.ts";
import { TeamController } from "./team.controller.ts";
import { TeamRepo } from "./team.repo.ts";
import { TeamService } from "./team.service.ts";

/** The merchants of the HTTP app: the contracts (MER1, R104), the team and the pickup points (MER6, PRO-01, PRO-03). */
export function merchantsOptions(deps: {
  db: Db;
  /** The sessions of a removed member end here. */
  redis: Redis;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [ContractsController, TeamController],
    providers: [
      {
        provide: ContractsService,
        useValue: new ContractsService({ port: new ContractsRepo(deps.db), now: deps.now }),
      },
      {
        provide: TeamService,
        useValue: new TeamService({
          port: new TeamRepo(deps.db),
          sessions: new SessionStore(deps.redis),
          now: deps.now,
        }),
      },
    ],
  };
}
