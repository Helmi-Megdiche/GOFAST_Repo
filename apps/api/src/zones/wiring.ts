import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { ZonesController } from "./zones.controller.ts";
import { ZonesRepo } from "./zones.repo.ts";
import { ZonesService } from "./zones.service.ts";

/** The zones admin of the HTTP app (ADM6, BO-13). */
export function zonesOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [ZonesController],
    providers: [
      {
        provide: ZonesService,
        useValue: new ZonesService({ port: new ZonesRepo(deps.db), now: deps.now }),
      },
    ],
  };
}
