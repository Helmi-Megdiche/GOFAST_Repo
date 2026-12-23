import type { components } from "@fastgo/contract";
import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import { AlertsRepo, type StaffAlert, type StaffAlertList } from "./alerts.repo.ts";

type ListParams = { state?: string; kind?: string; cursor?: string; limit?: number | string };

/** The clock of the API: the time an alert was handled (RV-08). */
export const ALERTS_CLOCK = Symbol("ALERTS_CLOCK");

/** RA7 (BO-01): the kept list of the alerts of staff. The guard has checked the role, the query and the body against the contract. */
@Controller("v1")
export class AlertsController {
  constructor(
    @Inject(AlertsRepo) private readonly alerts: AlertsRepo,
    @Inject(ALERTS_CLOCK) private readonly now: () => Date,
  ) {}

  @Get("alerts")
  @HttpCode(200)
  @Operation("listStaffAlerts")
  listStaffAlerts(@Query() query: ListParams, @Req() req: FastifyRequest): Promise<StaffAlertList> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.alerts.list(req.actor!, {
      state: query.state,
      kind: query.kind,
      cursor: query.cursor,
      limit,
    });
  }

  @Patch("alerts/:id")
  @HttpCode(200)
  @Operation("updateStaffAlert")
  updateStaffAlert(
    @Param("id") id: string,
    @Body() body: components["schemas"]["StaffAlertUpdate"],
    @Req() req: FastifyRequest,
  ): Promise<StaffAlert> {
    return this.alerts.setHandled(req.actor!, id, body.handled, this.now());
  }
}
