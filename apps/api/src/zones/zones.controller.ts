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
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  ZonesService,
  type ZoneCreateIn,
  type ZoneListOut,
  type ZoneLoadListOut,
  type ZoneMapOut,
  type ZoneSavedOut,
  type ZoneUpdateIn,
} from "./zones.service.ts";

/** The zone routes (BO-13, DR18). The guard has already checked the role, the body and the id against the contract. */
@Controller("v1")
export class ZonesController {
  constructor(@Inject(ZonesService) private readonly zones: ZonesService) {}

  @Get("zones")
  @HttpCode(200)
  @Operation("listZones")
  listZones(
    @Query() query: { cursor?: string; limit?: number | string },
    @Req() req: FastifyRequest,
  ): Promise<ZoneListOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.zones.list(req.actor!, { cursor: query.cursor, limit });
  }

  @Get("zones/map")
  @HttpCode(200)
  @Operation("getZonesMap")
  getZonesMap(@Req() req: FastifyRequest): Promise<ZoneMapOut> {
    return this.zones.map(req.actor!);
  }

  @Get("zones/load")
  @HttpCode(200)
  @Operation("listZoneLoads")
  listZoneLoads(
    @Query() query: { day?: string },
    @Req() req: FastifyRequest,
  ): Promise<ZoneLoadListOut> {
    return this.zones.load(req.actor!, query.day);
  }

  @Post("zones")
  @HttpCode(201)
  @Operation("createZone")
  createZone(@Body() body: ZoneCreateIn, @Req() req: FastifyRequest): Promise<ZoneSavedOut> {
    return this.zones.create(req.actor!, body);
  }

  @Patch("zones/:id")
  @HttpCode(200)
  @Operation("updateZone")
  updateZone(
    @Param("id") id: string,
    @Body() body: ZoneUpdateIn,
    @Req() req: FastifyRequest,
  ): Promise<ZoneSavedOut> {
    return this.zones.update(req.actor!, id, body);
  }
}
