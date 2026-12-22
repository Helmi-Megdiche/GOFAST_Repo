import { Body, Controller, HttpCode, Inject, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { scopeOf } from "../http/idempotency.ts";
import { Operation } from "../http/operation.ts";
import { RefundsService, type RefundCreateIn, type RefundOut } from "./refunds.service.ts";

/** The refund route (R606, R608, DR26). The guard has already checked the role, the body and the Idempotency-Key replay. */
@Controller("v1")
export class RefundsController {
  constructor(@Inject(RefundsService) private readonly refunds: RefundsService) {}

  @Post("refunds")
  @HttpCode(201)
  @Operation("createRefund")
  createRefund(@Body() body: RefundCreateIn, @Req() req: FastifyRequest): Promise<RefundOut> {
    return this.refunds.create(req.actor!, body, scopeOf(req));
  }
}
