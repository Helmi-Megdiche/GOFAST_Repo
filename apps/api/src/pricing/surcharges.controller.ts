import type { components } from "@fastgo/contract";
import type { SurchargeCode } from "@fastgo/domain";
import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import {
  SurchargesService,
  type SurchargeListOut,
  type SurchargeOut,
} from "./surcharges.service.ts";

/** ADM4 (CMD-04, R207, DR14, DR15). The guard has already checked the role, the code and the body against the contract. */
@Controller("v1")
export class SurchargesController {
  constructor(@Inject(SurchargesService) private readonly surcharges: SurchargesService) {}

  @Get("surcharges")
  @HttpCode(200)
  @Operation("listSurcharges")
  listSurcharges(@Req() req: FastifyRequest): Promise<SurchargeListOut> {
    return this.surcharges.list(req.actor!);
  }

  @Patch("surcharges/:code")
  @HttpCode(200)
  @Operation("updateSurcharge")
  updateSurcharge(
    @Param("code") code: SurchargeCode,
    @Body() body: components["schemas"]["SurchargeSwitch"],
    @Req() req: FastifyRequest,
  ): Promise<SurchargeOut> {
    return this.surcharges.switch(req.actor!, code, body.active);
  }
}
