import { Controller, Get, HttpCode, Inject, Query, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { ReturnsAnalysisService, type ReturnsAnalysisOut } from "./returns.service.ts";

/** PRO-09. The guard has already checked the role and the query against the contract. */
@Controller("v1")
export class ReturnsAnalysisController {
  constructor(@Inject(ReturnsAnalysisService) private readonly returns: ReturnsAnalysisService) {}

  @Get("me/returns-analysis")
  @HttpCode(200)
  @Operation("getReturnsAnalysis")
  async getReturnsAnalysis(
    @Query() query: { from: string; to: string },
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ReturnsAnalysisOut> {
    const body = await this.returns.get(req.actor!, { from: query.from, to: query.to });
    // A company's figures: no copy is kept by the browser or a proxy.
    void reply.header("Cache-Control", "no-store");
    return body;
  }
}
