import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { PROVISIONAL } from "../provisional.ts";
import { Operation } from "../http/operation.ts";
import {
  CashService,
  type CashConfirmIn,
  type CashCountIn,
  type CashHandoverIn,
  type CashResolveIn,
  type CashSessionDetailOut,
  type CashSessionListOut,
  type CashSessionOut,
  type MissionCashIn,
  type MissionCashOut,
} from "./cash.service.ts";
import type { CashSessionStatus } from "@fastgo/domain";

type ListParams = {
  status?: CashSessionStatus | CashSessionStatus[];
  driver_id?: string;
  late?: boolean | string;
  settled_unanswered?: boolean | string;
  cursor?: string;
  limit?: number | string;
};

const flagOf = (value: boolean | string | undefined): boolean | undefined =>
  value === undefined ? undefined : value === true || value === "true";

/** The cash session routes (FIN-06). The guard has already checked the role, the parameters and the body against the contract. */
@Controller("v1")
export class CashController {
  constructor(@Inject(CashService) private readonly cash: CashService) {}

  @Get("cash-sessions")
  @HttpCode(200)
  @Operation("listCashSessions")
  listCashSessions(
    @Query() query: ListParams,
    @Req() req: FastifyRequest,
  ): Promise<CashSessionListOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.cash.list(req.actor!, {
      status: query.status === undefined ? undefined : [query.status].flat(),
      driverId: query.driver_id,
      late: flagOf(query.late),
      settledUnanswered: flagOf(query.settled_unanswered),
      cursor: query.cursor,
      limit,
    });
  }

  @Get("cash-sessions/:id")
  @HttpCode(200)
  @Operation("getCashSession")
  getCashSession(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<CashSessionDetailOut> {
    return this.cash.get(req.actor!, id);
  }

  @Post("cash-sessions/:id/handover")
  @HttpCode(200)
  @Operation("declareCashHandover")
  declareCashHandover(
    @Param("id") id: string,
    @Body() body: CashHandoverIn,
    @Req() req: FastifyRequest,
  ): Promise<CashSessionOut> {
    return this.cash.declare(req.actor!, id, body);
  }

  @Post("cash-sessions/:id/count")
  @HttpCode(200)
  @Operation("countCashSession")
  countCashSession(
    @Param("id") id: string,
    @Body() body: CashCountIn,
    @Req() req: FastifyRequest,
  ): Promise<CashSessionOut> {
    return this.cash.count(req.actor!, id, body);
  }

  @Post("cash-sessions/:id/confirm")
  @HttpCode(200)
  @Operation("confirmCashCount")
  confirmCashCount(
    @Param("id") id: string,
    @Body() body: CashConfirmIn,
    @Req() req: FastifyRequest,
  ): Promise<CashSessionOut> {
    return this.cash.confirm(req.actor!, id, body);
  }

  @Post("cash-sessions/:id/resolve")
  @HttpCode(200)
  @Operation("resolveCashGap")
  resolveCashGap(
    @Param("id") id: string,
    @Body() body: CashResolveIn,
    @Req() req: FastifyRequest,
  ): Promise<CashSessionOut> {
    return this.cash.resolve(req.actor!, id, body);
  }

  /** LIV-08 (AL12): the driver's own mission; another driver's, like an unknown one, is 404. Replays by Idempotency-Key are the guard's. */
  @Post("missions/:id/cash")
  @HttpCode(200)
  @Operation("enterMissionCash")
  enterMissionCash(
    @Param("id") id: string,
    @Body() body: MissionCashIn,
    @Req() req: FastifyRequest,
  ): Promise<MissionCashOut> {
    return this.cash.enterMissionCash(req.actor!, id, body);
  }
}
