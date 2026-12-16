import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { DispatchController } from "./dispatch.controller.ts";
import { DispatchRepo } from "./dispatch.repo.ts";
import { DispatchService } from "./dispatch.service.ts";
import { DriverProfileService } from "./driver-profile.ts";

/** What GH-26 (26a) adds to the HTTP app: the staff moves of dispatch and incidents. */
export function dispatchOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  const service = new DispatchService({ port: new DispatchRepo(deps.db), now: deps.now });
  return {
    controllers: [DispatchController],
    providers: [
      { provide: DispatchService, useValue: service },
      { provide: DriverProfileService, useValue: new DriverProfileService(deps.db) },
    ],
  };
}
