import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import { VehiclesService } from "./vehicles.service.ts";

type Schemas = components["schemas"];
type Signed = NonNullable<FastifyRequest["actor"]>;

/** GES-03 (A27): the fleet, the papers of each vehicle and who drives it. */
@Controller("v1")
export class VehiclesController {
  constructor(@Inject(VehiclesService) private readonly vehicles: VehiclesService) {}

  @Get("vehicles")
  @HttpCode(200)
  @Operation("listVehicles")
  listVehicles(
    @Req() req: FastifyRequest,
    @Query() query: { in_service?: boolean | string; cursor?: string; limit?: number | string },
  ): Promise<Schemas["VehicleList"]> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    const inService =
      query.in_service === undefined ? undefined : String(query.in_service) === "true";
    return this.vehicles.list(req.actor as Signed, { inService, cursor: query.cursor, limit });
  }

  @Post("vehicles")
  @HttpCode(201)
  @Operation("createVehicle")
  createVehicle(
    @Body() body: Schemas["VehicleCreate"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["Vehicle"]> {
    return this.vehicles.create(req.actor as Signed, body);
  }

  @Get("vehicles/:id")
  @HttpCode(200)
  @Operation("getVehicle")
  getVehicle(@Param("id") id: string, @Req() req: FastifyRequest): Promise<Schemas["Vehicle"]> {
    return this.vehicles.get(req.actor as Signed, id);
  }

  @Patch("vehicles/:id")
  @HttpCode(200)
  @Operation("updateVehicle")
  updateVehicle(
    @Param("id") id: string,
    @Body() body: Schemas["VehicleChange"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["Vehicle"]> {
    return this.vehicles.update(req.actor as Signed, id, body);
  }
}
