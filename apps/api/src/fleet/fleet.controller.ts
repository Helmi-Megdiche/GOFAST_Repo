import type { components } from "@fastgo/contract";
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import { EquipmentService } from "./equipment.service.ts";
import { ExpensesService } from "./expenses.service.ts";
import { MaintenanceService } from "./maintenance.service.ts";
import { MileageService } from "./mileage.service.ts";

type Schemas = components["schemas"];
type Signed = NonNullable<FastifyRequest["actor"]>;
type Paging = { cursor?: string; limit?: number | string };

const limitOf = (q: Paging): number =>
  Math.min(Math.max(Number(q.limit ?? PROVISIONAL.pageSize), 1), PROVISIONAL.maxPageSize);

/** GES-07 (A27): the guard has checked the role, the key, the query and the body against the contract. */
@Controller("v1")
export class FleetController {
  constructor(
    @Inject(MileageService) private readonly mileage: MileageService,
    @Inject(MaintenanceService) private readonly maintenance: MaintenanceService,
    @Inject(EquipmentService) private readonly equipment: EquipmentService,
    @Inject(ExpensesService) private readonly expenses: ExpensesService,
  ) {}

  @Get("vehicles/:id/mileage")
  @HttpCode(200)
  @Operation("listVehicleMileage")
  listVehicleMileage(
    @Param("id") id: string,
    @Query() query: Paging,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["MileageReadingList"]> {
    return this.mileage.list(req.actor as Signed, id, {
      cursor: query.cursor,
      limit: limitOf(query),
    });
  }

  @Post("vehicles/:id/mileage")
  @HttpCode(201)
  @Operation("addVehicleMileage")
  addVehicleMileage(
    @Param("id") id: string,
    @Body() body: Schemas["MileageReadingCreate"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["MileageReading"]> {
    return this.mileage.add(req.actor as Signed, id, body);
  }

  @Delete("vehicles/:id/mileage/:reading_id")
  @HttpCode(204)
  @Operation("removeVehicleMileage")
  removeVehicleMileage(
    @Param("id") id: string,
    @Param("reading_id") readingId: string,
    @Req() req: FastifyRequest,
  ): Promise<void> {
    return this.mileage.remove(req.actor as Signed, id, readingId);
  }

  @Get("vehicle-maintenance")
  @HttpCode(200)
  @Operation("listVehicleMaintenance")
  listVehicleMaintenance(
    @Query() query: Paging & { vehicle_id?: string; state?: string },
    @Req() req: FastifyRequest,
  ): Promise<Schemas["MaintenanceList"]> {
    return this.maintenance.list(req.actor as Signed, {
      vehicleId: query.vehicle_id,
      state: query.state,
      cursor: query.cursor,
      limit: limitOf(query),
    });
  }

  @Post("vehicle-maintenance")
  @HttpCode(201)
  @Operation("createVehicleMaintenance")
  createVehicleMaintenance(
    @Body() body: Schemas["MaintenanceCreate"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["Maintenance"]> {
    return this.maintenance.create(req.actor as Signed, body);
  }

  @Patch("vehicle-maintenance/:id")
  @HttpCode(200)
  @Operation("updateVehicleMaintenance")
  updateVehicleMaintenance(
    @Param("id") id: string,
    @Body() body: Schemas["MaintenanceChange"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["Maintenance"]> {
    return this.maintenance.update(req.actor as Signed, id, body);
  }

  @Delete("vehicle-maintenance/:id")
  @HttpCode(204)
  @Operation("removeVehicleMaintenance")
  removeVehicleMaintenance(@Param("id") id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.maintenance.remove(req.actor as Signed, id);
  }

  @Get("equipment")
  @HttpCode(200)
  @Operation("listEquipment")
  listEquipment(
    @Query()
    query: Paging & { condition?: string; driver_id?: string; vehicle_id?: string; q?: string },
    @Req() req: FastifyRequest,
  ): Promise<Schemas["EquipmentList"]> {
    return this.equipment.list(req.actor as Signed, {
      condition: query.condition,
      driverId: query.driver_id,
      vehicleId: query.vehicle_id,
      q: query.q,
      cursor: query.cursor,
      limit: limitOf(query),
    });
  }

  @Post("equipment")
  @HttpCode(201)
  @Operation("createEquipment")
  createEquipment(
    @Body() body: Schemas["EquipmentCreate"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["Equipment"]> {
    return this.equipment.create(req.actor as Signed, body);
  }

  @Patch("equipment/:id")
  @HttpCode(200)
  @Operation("updateEquipment")
  updateEquipment(
    @Param("id") id: string,
    @Body() body: Schemas["EquipmentChange"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["Equipment"]> {
    return this.equipment.update(req.actor as Signed, id, body);
  }

  @Get("fleet-expenses")
  @HttpCode(200)
  @Operation("listFleetExpenses")
  listFleetExpenses(
    @Query()
    query: Paging & {
      vehicle_id?: string;
      category?: string;
      from?: string;
      to?: string;
      receipt?: string;
      purchase?: string;
    },
    @Req() req: FastifyRequest,
  ): Promise<Schemas["FleetExpenseList"]> {
    return this.expenses.list(req.actor as Signed, {
      vehicleId: query.vehicle_id,
      category: query.category,
      from: query.from,
      to: query.to,
      receipt: query.receipt,
      purchase: query.purchase,
      cursor: query.cursor,
      limit: limitOf(query),
    });
  }

  @Post("fleet-expenses")
  @HttpCode(201)
  @Operation("createFleetExpense")
  createFleetExpense(
    @Body() body: Schemas["FleetExpenseCreate"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["FleetExpense"]> {
    return this.expenses.create(req.actor as Signed, body);
  }

  @Get("fleet-expenses/:id")
  @HttpCode(200)
  @Operation("getFleetExpense")
  getFleetExpense(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["FleetExpense"]> {
    return this.expenses.get(req.actor as Signed, id);
  }

  @Patch("fleet-expenses/:id")
  @HttpCode(200)
  @Operation("updateFleetExpense")
  updateFleetExpense(
    @Param("id") id: string,
    @Body() body: Schemas["FleetExpenseChange"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["FleetExpense"]> {
    return this.expenses.update(req.actor as Signed, id, body);
  }

  @Delete("fleet-expenses/:id")
  @HttpCode(204)
  @Operation("removeFleetExpense")
  removeFleetExpense(@Param("id") id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.expenses.remove(req.actor as Signed, id);
  }
}
