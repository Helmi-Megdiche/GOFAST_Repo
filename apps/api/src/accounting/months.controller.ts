import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import {
  MonthsService,
  type BalanceOut,
  type ClosingOut,
  type MonthsOut,
} from "./months.service.ts";

type Schemas = components["schemas"];

/** Company figures: no copy is kept by the browser or a proxy. */
const noStore = (reply: FastifyReply) => void reply.header("Cache-Control", "no-store");

/** XA10 (GES-05, DR02): screen A24. The guard has already checked the role, the month and the body against the contract. */
@Controller("v1")
export class MonthsController {
  constructor(@Inject(MonthsService) private readonly monthsService: MonthsService) {}

  @Get("accounting-balance")
  @HttpCode(200)
  @Operation("getAccountingBalance")
  async balance(
    @Query() query: { from: string; to: string },
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<BalanceOut> {
    noStore(reply);
    return this.monthsService.balance(req.actor!, query.from, query.to);
  }

  @Get("accounting-months")
  @HttpCode(200)
  @Operation("listAccountingMonths")
  async list(
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<MonthsOut> {
    noStore(reply);
    return this.monthsService.months(req.actor!);
  }

  @Post("accounting-months/:month/close")
  @HttpCode(200)
  @Operation("closeAccountingMonth")
  async close(
    @Param("month") month: string,
    @Body() body: Schemas["AccountingMonthClose"],
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ClosingOut> {
    noStore(reply);
    return this.monthsService.close(req.actor!, month, body);
  }

  @Post("accounting-months/:month/reopen")
  @HttpCode(200)
  @Operation("reopenAccountingMonth")
  async reopen(
    @Param("month") month: string,
    @Body() body: Schemas["AccountingMonthReopen"],
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ClosingOut> {
    noStore(reply);
    return this.monthsService.reopen(req.actor!, month, body.reason);
  }
}
