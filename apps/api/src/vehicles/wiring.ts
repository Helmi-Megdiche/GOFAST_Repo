import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { VehiclesController } from "./vehicles.controller.ts";
import { VehiclesService } from "./vehicles.service.ts";

/** The vehicles of the HTTP app (GES-03, A27). */
export function vehiclesOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [VehiclesController],
    providers: [{ provide: VehiclesService, useValue: new VehiclesService(deps) }],
  };
}
