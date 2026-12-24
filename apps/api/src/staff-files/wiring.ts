import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { StaffFilesController } from "./staff-files.controller.ts";
import { StaffFilesService } from "./staff-files.service.ts";

/** The HR files, leave and clocking of the HTTP app (GES-06, A26). */
export function staffFilesOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [StaffFilesController],
    providers: [{ provide: StaffFilesService, useValue: new StaffFilesService(deps) }],
  };
}
