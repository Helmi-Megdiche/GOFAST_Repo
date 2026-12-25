import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { scopeOf } from "../../http/idempotency.ts";
import { Operation } from "../../http/operation.ts";
import { PROVISIONAL } from "../../provisional.ts";
import {
  type PartnerOrderIn,
  type PartnerOrderList,
  type PartnerOrderOut,
  PartnerOrdersService,
  type WeightPriceAnswerIn,
  type WeightPriceOut,
} from "./partner-orders.service.ts";

/** XA3 (PRO-07, EX13). The guard has read the actor from the API key and checked the body, the ids and the query. */
@Controller("v1/partner")
export class PartnerOrdersController {
  constructor(@Inject(PartnerOrdersService) private readonly orders: PartnerOrdersService) {}

  @Post("orders")
  @HttpCode(201)
  @Operation("createPartnerOrder")
  createPartnerOrder(
    @Body() body: PartnerOrderIn,
    @Req() req: FastifyRequest,
  ): Promise<PartnerOrderOut> {
    // the guard requires the key of a keyed route, so there is a scope
    return this.orders.create(req.actor!, body, scopeOf(req)!);
  }

  @Get("orders")
  @HttpCode(200)
  @Operation("listPartnerOrders")
  listPartnerOrders(
    @Query() query: { cursor?: string; limit?: string; reference?: string },
    @Req() req: FastifyRequest,
  ): Promise<PartnerOrderList> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    const { cursor, reference } = query;
    return this.orders.list(req.actor!, { cursor, limit, reference });
  }

  @Get("orders/:id")
  @HttpCode(200)
  @Operation("getPartnerOrder")
  getPartnerOrder(@Param("id") id: string, @Req() req: FastifyRequest): Promise<PartnerOrderOut> {
    return this.orders.get(req.actor!, id);
  }

  @Post("orders/:id/weight-price")
  @HttpCode(200)
  @Operation("answerPartnerWeightPrice")
  answerPartnerWeightPrice(
    @Param("id") id: string,
    @Body() body: WeightPriceAnswerIn,
    @Req() req: FastifyRequest,
  ): Promise<WeightPriceOut> {
    return this.orders.answerWeightPrice(req.actor!, id, body);
  }
}
