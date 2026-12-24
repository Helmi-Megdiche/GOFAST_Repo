import type { AppOptions } from "../app.module.ts";
import type { Db } from "../db/index.ts";
import { EquipmentService } from "./equipment.service.ts";
import { ExpensesService } from "./expenses.service.ts";
import { FleetController } from "./fleet.controller.ts";
import { MaintenanceService } from "./maintenance.service.ts";
import { MileageService } from "./mileage.service.ts";

/** Mileage, maintenance, equipment and expenses of the fleet in the HTTP app (GES-07, A27). */
export function fleetOptions(deps: {
  db: Db;
  now?: () => Date;
}): Pick<AppOptions, "controllers" | "providers"> {
  return {
    controllers: [FleetController],
    providers: [
      { provide: MileageService, useValue: new MileageService(deps) },
      { provide: MaintenanceService, useValue: new MaintenanceService(deps) },
      { provide: EquipmentService, useValue: new EquipmentService(deps) },
      { provide: ExpensesService, useValue: new ExpensesService(deps) },
    ],
  };
}
