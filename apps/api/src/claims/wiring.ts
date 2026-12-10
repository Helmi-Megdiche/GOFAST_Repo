import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { ClaimsController } from "./claims.controller.ts";
import { ClaimsRepo } from "./claims.repo.ts";
import { ClaimsService } from "./claims.service.ts";

/** What GH-24 adds to the HTTP app: the client's claims. */
export function claimsOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [ClaimsController],
    providers: [
      {
        provide: ClaimsService,
        useValue: new ClaimsService({ port: new ClaimsRepo(deps.db), now: deps.now }),
      },
    ],
  };
}
