import { Body, Controller, Get, HttpCode, Inject, Post, Query, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { sendPdf } from "../invoices/documents.controller.ts";
import type { ReportPdf } from "./pdf/render.ts";
import {
  ReportsService,
  type CustomersReportOut,
  type DelaysReportOut,
  type DriversReportOut,
  type OrdersReportOut,
  type ReportPeriod,
  type ResultsReportOut,
  type SatisfactionReportOut,
} from "./reports.service.ts";

/** BO-17: the reports of screen A29. The guard has already checked the role (DR32) and the query or body against the contract. */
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

  @Get("drivers")
  @HttpCode(200)
  @Operation("getDriversReport")
  async driversReport(
    @Query() query: ReportPeriod,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DriversReportOut> {
    const report = await this.reports.driversReport(req.actor!, { from: query.from, to: query.to });
    // Names of people, as above.
    void reply.header("Cache-Control", "no-store");
    return report;
  }

  @Get("delays")
  @HttpCode(200)
  @Operation("getDelaysReport")
  async delaysReport(
    @Query() query: ReportPeriod,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<DelaysReportOut> {
    const report = await this.reports.delaysReport(req.actor!, { from: query.from, to: query.to });
    // The same rule for every report.
    void reply.header("Cache-Control", "no-store");
    return report;
  }

  @Get("results")
  @HttpCode(200)
  @Operation("getResultsReport")
  async resultsReport(
    @Query() query: ReportPeriod,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ResultsReportOut> {
    const report = await this.reports.resultsReport(req.actor!, { from: query.from, to: query.to });
    // Names of people, as above.
    void reply.header("Cache-Control", "no-store");
    return report;
  }

  @Get("customers")
  @HttpCode(200)
  @Operation("getCustomersReport")
  async customersReport(
    @Query() query: ReportPeriod,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<CustomersReportOut> {
    const report = await this.reports.customersReport(req.actor!, {
      from: query.from,
      to: query.to,
    });
    // Names of people, as above.
    void reply.header("Cache-Control", "no-store");
    return report;
  }

  @Get("satisfaction")
  @HttpCode(200)
  @Operation("getSatisfactionReport")
  async satisfactionReport(
    @Query() query: ReportPeriod,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<SatisfactionReportOut> {
    const report = await this.reports.satisfactionReport(req.actor!, {
      from: query.from,
      to: query.to,
    });
    // Names of people, as above.
    void reply.header("Cache-Control", "no-store");
    return report;
  }

  /** The body holds names: it is not stored and not logged (the request log never reads a body). */
  @Post("pdf")
  @HttpCode(200)
  @Operation("createReportPdf")
  async createReportPdf(
    @Body() body: ReportPdf,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Buffer> {
    return sendPdf(reply, await this.reports.reportPdf(body));
  }
}
