import { Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import {
  WeeklyControlService,
  type WeeklyControlCheckOut,
  type WeeklyControlOut,
} from "./weekly-control.service.ts";

/** R706: the weekly control of management. The guard has already checked the role and the shape of `week` against the contract. */
@Controller("v1/weekly-controls")
export class WeeklyControlController {
  constructor(
    @Inject(WeeklyControlService) private readonly weeklyControlService: WeeklyControlService,
  ) {}

  @Get(":week")
  @HttpCode(200)
  @Operation("getWeeklyControl")
  async week(
    @Param("week") week: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<WeeklyControlOut> {
    const out = await this.weeklyControlService.week(req.actor!, week);
    // Company figures: no copy is kept by the browser or a proxy.
    void reply.header("Cache-Control", "no-store");
    return out;
  }

  @Post(":week/check")
  @HttpCode(200)
  @Operation("checkWeeklyControl")
  async check(
    @Param("week") week: string,
    @Req() req: FastifyRequest,
  ): Promise<WeeklyControlCheckOut> {
    return this.weeklyControlService.check(req.actor!, week);
  }
}
