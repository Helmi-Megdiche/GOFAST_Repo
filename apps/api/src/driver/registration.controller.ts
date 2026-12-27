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
import type { components } from "@fastgo/contract";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import { DriverPageService } from "./driver-page.service.ts";
import { RegistrationService } from "./registration.service.ts";

type Schemas = components["schemas"];
type Signed = NonNullable<FastifyRequest["actor"]>;

/** The first of fr, ar, en in Accept-Language, else fr. */
const localeOf = (req: FastifyRequest): string => {
  const first = String(req.headers["accept-language"] ?? "")
    .split(",")[0]
    ?.trim()
    .slice(0, 2)
    .toLowerCase();
  return first === "ar" || first === "en" ? first : "fr";
};

/** BO-11, LIV-01 (#189): the drivers list, the driver page, a new driver, the registration of their phone and the first launch of the app. */
@Controller("v1")
export class RegistrationController {
  constructor(
    @Inject(RegistrationService) private readonly registration: RegistrationService,
    @Inject(DriverPageService) private readonly page: DriverPageService,
  ) {}

  @Get("drivers")
  @HttpCode(200)
  @Operation("listDrivers")
  listDrivers(
    @Req() req: FastifyRequest,
    @Query() query: { cursor?: string; limit?: number | string; closed?: boolean | string },
  ): Promise<Schemas["DriverList"]> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.registration.list(req.actor as Signed, {
      cursor: query.cursor,
      limit,
      closed: String(query.closed) === "true",
    });
  }

  @Get("drivers/:id")
  @HttpCode(200)
  @Operation("getDriver")
  getDriver(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverListItem"]> {
    return this.registration.get(req.actor as Signed, id);
  }

  @Get("drivers/:id/performance")
  @HttpCode(200)
  @Operation("getDriverPerformance")
  getDriverPerformance(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverPerformance"]> {
    return this.page.performance(req.actor as Signed, id);
  }

  @Get("drivers/:id/ratings")
  @HttpCode(200)
  @Operation("getDriverRatings")
  getDriverRatings(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverRatings"]> {
    return this.page.ratings(req.actor as Signed, id);
  }

  @Get("drivers/:id/cash")
  @HttpCode(200)
  @Operation("getDriverCash")
  getDriverCash(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverCash"]> {
    return this.page.cash(req.actor as Signed, id);
  }

  @Post("drivers")
  @HttpCode(201)
  @Operation("createDriver")
  createDriver(
    @Body() body: Schemas["DriverCreate"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverListItem"]> {
    return this.registration.create(req.actor as Signed, body);
  }

  @Post("drivers/:id/phone-registration")
  @HttpCode(200)
  @Operation("openDriverPhoneRegistration")
  openDriverPhoneRegistration(
    @Param("id") id: string,
    @Body() body: Schemas["DriverPhoneRegistrationRequest"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverListItem"]> {
    return this.registration.openRegistration(req.actor as Signed, id, body);
  }

  @Delete("drivers/:id/phone-registration")
  @HttpCode(200)
  @Operation("cancelDriverPhoneRegistration")
  cancelDriverPhoneRegistration(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverListItem"]> {
    return this.registration.cancelRegistration(req.actor as Signed, id);
  }

  @Patch("drivers/:id")
  @HttpCode(200)
  @Operation("updateDriver")
  updateDriver(
    @Param("id") id: string,
    @Body() body: Schemas["DriverChange"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverListItem"]> {
    return this.registration.rename(req.actor as Signed, id, body);
  }

  @Post("drivers/:id/close")
  @HttpCode(200)
  @Operation("closeDriverAccess")
  closeDriverAccess(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverListItem"]> {
    return this.registration.close(req.actor as Signed, id);
  }

  @Post("drivers/:id/close-unreachable")
  @HttpCode(200)
  @Operation("closeUnreachableDriver")
  closeUnreachableDriver(
    @Param("id") id: string,
    @Body() body: Schemas["DriverCloseUnreachable"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverListItem"]> {
    return this.registration.closeUnreachable(req.actor as Signed, id, body);
  }

  @Post("drivers/:id/reopen")
  @HttpCode(200)
  @Operation("reopenDriverAccess")
  reopenDriverAccess(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverListItem"]> {
    return this.registration.reopen(req.actor as Signed, id);
  }

  @Post("driver/registrations/code")
  @HttpCode(202)
  @Operation("sendDriverRegistrationCode")
  sendDriverRegistrationCode(
    @Body() body: Schemas["DriverRegistrationCodeRequest"],
    @Req() req: FastifyRequest,
  ): Promise<{ expires_at: string; resend_at: string }> {
    return this.registration.sendCode(body, { ip: req.ip, locale: localeOf(req) });
  }

  @Post("driver/registrations")
  @HttpCode(201)
  @Operation("registerDriverPhone")
  registerDriverPhone(
    @Body() body: Schemas["DriverRegistrationRequest"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverDeviceHint"]> {
    return this.registration.register(body, { ip: req.ip });
  }
}
