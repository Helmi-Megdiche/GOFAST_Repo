import { Controller, Get, HttpCode, Inject, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { MerchantHomeService, type MerchantDashboardOut } from "./home.service.ts";

/** MER7 (P01). The guard has already checked the role against the contract. */
@Controller("v1")
export class MerchantHomeController {
  constructor(@Inject(MerchantHomeService) private readonly home: MerchantHomeService) {}

  @Get("me/merchant-dashboard")
  @HttpCode(200)
  @Operation("getMerchantDashboard")
  getMerchantDashboard(@Req() req: FastifyRequest): Promise<MerchantDashboardOut> {
    return this.home.get(req.actor!);
  }
}
