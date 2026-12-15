import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { CashController } from "./cash.controller.ts";
import { CashRepo } from "./cash.repo.ts";
import { CashService } from "./cash.service.ts";

/** What GH-234 (C3) adds to the HTTP app: the cash sessions of the drivers, their count and the resolution of a gap (FIN-06). */
export function cashOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  const service = new CashService({ port: new CashRepo(deps.db), now: deps.now });
  return {
    controllers: [CashController],
    providers: [{ provide: CashService, useValue: service }],
  };
}
