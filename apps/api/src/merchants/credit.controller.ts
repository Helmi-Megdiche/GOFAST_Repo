import { Controller, Get, HttpCode, Inject, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { CreditService, type CreditBalanceOut } from "./credit.service.ts";

/** MER3 (PRO-05, R211). The guard has already checked the role and the query against the contract. */
@Controller("v1")
export class CreditController {
  constructor(@Inject(CreditService) private readonly credit: CreditService) {}

  @Get("credit-balance")
  @HttpCode(200)
  @Operation("getCreditBalance")
  getCreditBalance(
    @Query() query: { company_id?: string },
    @Req() req: FastifyRequest,
  ): Promise<CreditBalanceOut> {
    return this.credit.get(req.actor!, query.company_id);
  }
}
