import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  PromoCodesService,
  type PromoCodeCreateIn,
  type PromoCodeOut,
  type PromoCodePageOut,
} from "./promo-codes.service.ts";

/** The promo code routes (CMD-10). The guard has already checked the role, the key, the body and the id against the contract. */
@Controller("v1")
export class PromoCodesController {
  constructor(@Inject(PromoCodesService) private readonly promoCodes: PromoCodesService) {}

  @Get("promo-codes")
  @HttpCode(200)
  @Operation("listPromoCodes")
  listPromoCodes(
    @Query() query: { cursor?: string; limit?: number | string },
    @Req() req: FastifyRequest,
  ): Promise<PromoCodePageOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.promoCodes.list(req.actor!, { cursor: query.cursor, limit });
  }

  @Post("promo-codes")
  @HttpCode(201)
  @Operation("createPromoCode")
  createPromoCode(
    @Body() body: PromoCodeCreateIn,
    @Req() req: FastifyRequest,
  ): Promise<PromoCodeOut> {
    return this.promoCodes.create(req.actor!, body);
  }

  @Post("promo-codes/:id/approve")
  @HttpCode(200)
  @Operation("approvePromoCode")
  approvePromoCode(@Param("id") id: string, @Req() req: FastifyRequest): Promise<PromoCodeOut> {
    return this.promoCodes.approve(req.actor!, id);
  }

  @Post("promo-codes/:id/stop")
  @HttpCode(200)
  @Operation("stopPromoCode")
  stopPromoCode(@Param("id") id: string, @Req() req: FastifyRequest): Promise<PromoCodeOut> {
    return this.promoCodes.stop(req.actor!, id);
  }
}
