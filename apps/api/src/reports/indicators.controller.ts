import { Controller, Get, HttpCode, Inject, Query, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { IndicatorsService, type BreakdownOut, type IndicatorsOut } from "./indicators.service.ts";

/** GES-04, QB1 (GES-08): the indicators of screen A30. The guard has already checked the role (DR02) and the query against the contract. */
@Controller("v1/indicators")
export class IndicatorsController {
  constructor(@Inject(IndicatorsService) private readonly indicatorsService: IndicatorsService) {}

  @Get()
  @HttpCode(200)
  @Operation("getIndicators")
  async indicators(
    @Query() query: { month: string },
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<IndicatorsOut> {
    const out = await this.indicatorsService.indicators(req.actor!, query.month);
    // Company figures: no copy is kept by the browser or a proxy.
    void reply.header("Cache-Control", "no-store");
    return out;
  }

  @Get("breakdown")
  @HttpCode(200)
  @Operation("getIndicatorsBreakdown")
  async breakdown(
    @Query() query: { month: string },
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<BreakdownOut> {
    const out = await this.indicatorsService.breakdown(req.actor!, query.month);
    void reply.header("Cache-Control", "no-store");
    return out;
  }
}
