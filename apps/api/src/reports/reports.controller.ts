import { Controller, Get, HttpCode, Inject, Query, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { ReportsService, type OrdersReportOut, type ReportPeriod } from "./reports.service.ts";

/** BO-17: the reports of screen A29. The guard has already checked the role (DR32) and the query against the contract. */
@Controller("v1/reports")
export class ReportsController {
  constructor(@Inject(ReportsService) private readonly reports: ReportsService) {}

  @Get("orders")
  @HttpCode(200)
  @Operation("getOrdersReport")
  async ordersReport(
    @Query() query: ReportPeriod,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<OrdersReportOut> {
    const report = await this.reports.ordersReport(req.actor!, { from: query.from, to: query.to });
    // Names of people: no copy is kept by the browser or a proxy.
    void reply.header("Cache-Control", "no-store");
    return report;
  }
}
