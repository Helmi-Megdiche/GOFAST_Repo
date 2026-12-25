import { Controller, Get, Inject, Param, Req, Res } from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { OrderCashReceiptsService } from "./cash-receipts.service.ts";

type Schemas = components["schemas"];

/** LIV-08: the receipts of the cash paid for the customer's order. The guard has checked the role and the path against the contract. */
@Controller("v1")
export class OrderCashReceiptsController {
  constructor(
    @Inject(OrderCashReceiptsService) private readonly receipts: OrderCashReceiptsService,
  ) {}

  @Get("orders/:id/cash-receipts")
  @Operation("getOrderCashReceipts")
  getOrderCashReceipts(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Schemas["OrderCashReceipts"]> {
    // money of one customer: never kept by a cache (also set on the 404)
    void reply.header("Cache-Control", "no-store");
    return this.receipts.read(req.actor!, id);
  }
}
