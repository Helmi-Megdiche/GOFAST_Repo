import { Controller, Get, HttpCode, Inject, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import { CodBalanceService, type CodBalanceOut } from "./cod-balance.service.ts";

type Params = {
  payout_on: string;
  company_id?: string;
  cursor?: string;
  limit?: number | string;
};

/** The COD still to pay out (FIN-08, DR30). The guard has already checked the role and the query against the contract. */
@Controller("v1")
export class CodBalanceController {
  constructor(@Inject(CodBalanceService) private readonly balance: CodBalanceService) {}

  @Get("cod-balance")
  @HttpCode(200)
  @Operation("getCodBalance")
  getCodBalance(@Query() query: Params, @Req() req: FastifyRequest): Promise<CodBalanceOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.balance.get(req.actor!, {
      payoutOn: query.payout_on,
      companyId: query.company_id,
      cursor: query.cursor,
      limit,
    });
  }
}
