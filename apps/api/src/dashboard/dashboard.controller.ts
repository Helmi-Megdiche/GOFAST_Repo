import { Controller, Get, HttpCode, Inject, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { DashboardMoneyService, type DashboardMoneyOut } from "./dashboard-money.service.ts";
import { DashboardService, type DashboardOut, type DashboardPeriod } from "./dashboard.service.ts";

/** BO-01 (26d): the dashboard and its money. The guard has already checked the role (DR01, DR02) and `period` against the contract. */
@Controller("v1/dashboard")
export class DashboardController {
  constructor(
    @Inject(DashboardService) private readonly dashboard: DashboardService,
    @Inject(DashboardMoneyService) private readonly figures: DashboardMoneyService,
  ) {}

  @Get()
  @HttpCode(200)
  @Operation("getDashboard")
  get(
    @Query("period") period: DashboardPeriod | undefined,
    @Req() req: FastifyRequest,
  ): Promise<DashboardOut> {
    return this.dashboard.get(req.actor!, period);
  }

  @Get("money")
  @HttpCode(200)
  @Operation("getDashboardMoney")
  money(@Req() req: FastifyRequest): Promise<DashboardMoneyOut> {
    return this.figures.get(req.actor!);
  }
}
