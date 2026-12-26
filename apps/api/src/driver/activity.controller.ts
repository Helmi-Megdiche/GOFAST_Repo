import { Body, Controller, Get, HttpCode, Inject, Param, Put, Query, Req } from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { DriverActivityService } from "./activity.service.ts";

type Schemas = components["schemas"];
type Signed = NonNullable<FastifyRequest["actor"]>;

/** LIV-11 (AL18, AL19, A13): the history and the planning of a driver; ZC8 (AL20): their vehicle. The guard has checked the role, the parameters and the body. */
@Controller("v1")
export class DriverActivityController {
  constructor(@Inject(DriverActivityService) private readonly activity: DriverActivityService) {}

  @Get("driver/history")
  @HttpCode(200)
  @Operation("getDriverHistory")
  getDriverHistory(
    @Req() req: FastifyRequest,
    @Query() query: { month?: string },
  ): Promise<Schemas["DriverHistory"]> {
    return this.activity.history(req.actor as Signed, query.month);
  }

  @Get("driver/history/:day")
  @HttpCode(200)
  @Operation("getDriverHistoryDay")
  getDriverHistoryDay(
    @Param("day") day: string,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverHistoryDay"]> {
    return this.activity.historyDay(req.actor as Signed, day);
  }

  @Get("driver/planning")
  @HttpCode(200)
  @Operation("getDriverPlanning")
  getDriverPlanning(@Req() req: FastifyRequest): Promise<Schemas["DriverPlanning"]> {
    return this.activity.planning(req.actor as Signed);
  }

  @Get("driver/vehicle")
  @HttpCode(200)
  @Operation("getDriverOwnVehicle")
  getDriverOwnVehicle(@Req() req: FastifyRequest): Promise<Schemas["DriverOwnVehicle"]> {
    return this.activity.vehicle(req.actor as Signed);
  }

  @Put("driver/unavailable-days")
  @HttpCode(200)
  @Operation("setDriverUnavailableDays")
  setDriverUnavailableDays(
    @Body() body: Schemas["UnavailableDays"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverPlanning"]> {
    return this.activity.setUnavailableDays(req.actor as Signed, body.days);
  }

  @Get("drivers/:id/planning")
  @HttpCode(200)
  @Operation("getDriverPlanningForStaff")
  getDriverPlanningForStaff(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverPlanningForStaff"]> {
    return this.activity.staffPlanning(req.actor as Signed, id);
  }

  @Put("drivers/:id/weekly-hours")
  @HttpCode(200)
  @Operation("setDriverWeeklyHours")
  setDriverWeeklyHours(
    @Param("id") id: string,
    @Body() body: Schemas["WeeklyHours"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverPlanningForStaff"]> {
    return this.activity.setWeeklyHours(req.actor as Signed, id, body.shifts);
  }
}
