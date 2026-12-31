import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyReply, FastifyRequest } from "fastify";
import { type CsrfOptions, CSRF_OPTIONS } from "../auth/csrf.ts";
import { driverCookieOptions } from "../auth/sessions.ts";
import { ownOrigin } from "../http/door.ts";
import { ApiError } from "../http/errors.ts";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import { DriverService } from "./driver.service.ts";

type Schemas = components["schemas"];
type Signed = NonNullable<FastifyRequest["actor"]>;

/** GH-205 DA1: LIV-01 sign-in by phone and PIN, DR19 and DR20 the phones. The sign-out is `DELETE /v1/sessions` (auth). */
@Controller("v1")
export class DriverController {
  constructor(
    @Inject(DriverService) private readonly drivers: DriverService,
    @Inject(CSRF_OPTIONS) private readonly cookie: CsrfOptions,
  ) {}

  @Get("driver/devices/:device_id")
  @HttpCode(200)
  @Operation("getDriverDevice")
  getDriverDevice(
    @Param("device_id") deviceId: string,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverDeviceHint"]> {
    return this.drivers.hint(deviceId, req.ip);
  }

  @Post("driver/sessions")
  @HttpCode(201)
  @Operation("createDriverSession")
  async createDriverSession(
    @Body() body: Schemas["DriverSignInRequest"],
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Schemas["DriverSignedIn"]> {
    // Login CSRF (supervisor on #205, 13 Dec): the cookie transport opens a website session, so it needs the Origin of its door (SEC5) and a
    // JSON body even without a cookie, like the other session openers (#192). The Android app (bearer) sends no cookie.
    if (body.transport !== "bearer") {
      const json = /^application\/json(\s*;|$)/i.test(String(req.headers["content-type"] ?? ""));
      if (!ownOrigin(this.cookie.allowedOrigins, req.headers) || !json)
        throw new ApiError("ACCESS_DENIED");
    }
    const previousSession = (req.cookies ?? {})[this.cookie.cookieName];
    const s = await this.drivers.signIn(body, { ip: req.ip, previousSession });
    if (s.cookie) void reply.setCookie(this.cookie.cookieName, s.sessionId, driverCookieOptions());
    return s.body;
  }

  @Get("driver/session")
  @HttpCode(200)
  @Operation("getDriverSession")
  getDriverSession(@Req() req: FastifyRequest): Promise<Schemas["DriverMe"]> {
    return this.drivers.me(req.actor as Signed);
  }

  @Put("driver/pin")
  @HttpCode(204)
  @Operation("changeDriverPin")
  async changeDriverPin(
    @Body() body: Schemas["DriverPinChange"],
    @Req() req: FastifyRequest,
  ): Promise<void> {
    // The session this request came with, as the sign-out finds it: the bearer, else the cookie.
    const id = req.bearerSession ?? (req.cookies ?? {})[this.cookie.cookieName]!;
    await this.drivers.changePin(req.actor as Signed, id, body);
  }

  @Get("driver/duty")
  @HttpCode(200)
  @Operation("getDriverDuty")
  getDriverDuty(@Req() req: FastifyRequest): Promise<Schemas["DutyState"]> {
    return this.drivers.duty(req.actor as Signed);
  }

  @Put("driver/duty")
  @HttpCode(200)
  @Operation("setDriverDuty")
  setDriverDuty(
    @Body() body: Schemas["DutyChange"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DutyState"]> {
    return this.drivers.setDuty(req.actor as Signed, body.on_duty);
  }

  @Get("missions")
  @HttpCode(200)
  @Operation("listMissions")
  listMissions(
    @Req() req: FastifyRequest,
    @Query() query: { status?: string | string[]; cursor?: string; limit?: number | string },
  ): Promise<Schemas["MissionList"]> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.drivers.listMissions(req.actor as Signed, {
      status: query.status === undefined ? undefined : [query.status].flat(),
      cursor: query.cursor,
      limit,
    });
  }

  @Post("missions/:id/accept")
  @HttpCode(200)
  @Operation("acceptMission")
  acceptMission(@Param("id") id: string, @Req() req: FastifyRequest): Promise<Schemas["Mission"]> {
    return this.drivers.acceptMission(req.actor as Signed, id);
  }

  @Post("missions/:id/refuse")
  @HttpCode(200)
  @Operation("refuseMission")
  refuseMission(
    @Param("id") id: string,
    @Body() body: Schemas["MissionRefuseRequest"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["MissionRefused"]> {
    return this.drivers.refuseMission(req.actor as Signed, id, body.reason);
  }

  @Post("missions/:id/events")
  @HttpCode(200)
  @Operation("createMissionEvent")
  createMissionEvent(
    @Param("id") id: string,
    @Body() body: Schemas["MissionEventRequest"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["Mission"]> {
    return this.drivers.createMissionEvent(req.actor as Signed, id, body);
  }

  @Post("parcels/:id/proofs")
  @HttpCode(200)
  @Operation("createParcelProof")
  createParcelProof(
    @Param("id") id: string,
    @Body() body: Schemas["ParcelProofRequest"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["ProofResult"]> {
    return this.drivers.createParcelProof(req.actor as Signed, id, body);
  }

  @Post("parcels/:id/validation-requests")
  @HttpCode(200)
  @Operation("requestAgentValidation")
  requestAgentValidation(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["AgentValidation"]> {
    return this.drivers.requestAgentValidation(req.actor as Signed, id);
  }

  @Post("positions")
  @HttpCode(200)
  @Operation("createPositions")
  createPositions(
    @Body() body: Schemas["PositionBatch"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["PositionBatchResult"]> {
    return this.drivers.recordPositions(req.actor as Signed, body);
  }

  @Get("devices")
  @HttpCode(200)
  @Operation("listDevices")
  listDevices(
    @Req() req: FastifyRequest,
    @Query() query: { driver_id?: string; cursor?: string; limit?: number | string },
  ): Promise<Schemas["DeviceList"]> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.drivers.list(req.actor as Signed, {
      driverId: query.driver_id,
      cursor: query.cursor,
      limit,
    });
  }

  @Delete("devices/:id")
  @HttpCode(204)
  @Operation("deleteDevice")
  async deleteDevice(@Param("id") id: string, @Req() req: FastifyRequest): Promise<void> {
    await this.drivers.remove(req.actor as Signed, id);
  }
}
