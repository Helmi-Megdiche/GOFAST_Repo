import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { MeController } from "./me.controller.ts";
import { MeRepo } from "./me.repo.ts";
import { MeService } from "./me.service.ts";

/** What GH-122 adds to the HTTP app: the address book and the saved recipients. */
export function meOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [MeController],
    providers: [
      { provide: MeService, useValue: new MeService({ port: new MeRepo(deps.db), now: deps.now }) },
    ],
  };
}
