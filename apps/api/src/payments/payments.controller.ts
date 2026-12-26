import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { PROVISIONAL } from "../provisional.ts";
import { scopeOf } from "../http/idempotency.ts";
import { Operation } from "../http/operation.ts";
import {
  PaymentsService,
  type PaymentCancelIn,
  type PaymentCreateIn,
  type PaymentListOut,
  type PaymentMethodReadOut,
  type PaymentOut,
  type PaymentStatusOut,
} from "./payments.service.ts";

type ListParams = {
  invoice_id?: string;
  customer_id?: string;
  customer_record_id?: string;
  status?: PaymentStatusOut;
  method?: PaymentMethodReadOut;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: number | string;
};

/** The payment routes (FIN-05, R608, DR26). The guard has already checked the role, the parameters, the body and the Idempotency-Key replay. */
@Controller("v1")
export class PaymentsController {
  constructor(@Inject(PaymentsService) private readonly payments: PaymentsService) {}

  @Post("payments")
  @HttpCode(201)
  @Operation("createPayment")
  createPayment(@Body() body: PaymentCreateIn, @Req() req: FastifyRequest): Promise<PaymentOut> {
    return this.payments.create(req.actor!, body, scopeOf(req));
  }

  @Get("payments")
  @HttpCode(200)
  @Operation("listPayments")
  listPayments(@Query() query: ListParams, @Req() req: FastifyRequest): Promise<PaymentListOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.payments.list(req.actor!, {
      invoiceId: query.invoice_id,
      customerId: query.customer_id,
      customerRecordId: query.customer_record_id,
      status: query.status,
      method: query.method,
      from: query.from,
      to: query.to,
      cursor: query.cursor,
      limit,
    });
  }

  @Post("payments/:id/cancel")
  @HttpCode(200)
  @Operation("cancelPayment")
  cancelPayment(
    @Param("id") id: string,
    @Body() body: PaymentCancelIn,
    @Req() req: FastifyRequest,
  ): Promise<PaymentOut> {
    return this.payments.cancel(req.actor!, id, body);
  }
}
