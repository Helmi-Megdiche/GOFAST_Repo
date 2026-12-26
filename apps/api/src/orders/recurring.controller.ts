import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import type { OrderOut } from "./orders.service.ts";
import type { RecurringOut } from "./recurring.repo.ts";
import {
  type RecurringCreateIn,
  type RecurringDayOrderIn,
  type RecurringDetailOut,
  RecurringService,
} from "./recurring.service.ts";

/**
 * CMD-11: the recurring orders of the signed-in customer or merchant; BO-10, DR03: staff list those of one customer, and nothing else.
 * The guard has checked the role, the parameters and the body.
 */
@Controller("v1/recurring-orders")
export class RecurringController {
  constructor(@Inject(RecurringService) private readonly recurring: RecurringService) {}

  @Get()
  @HttpCode(200)
  @Operation("listRecurringOrders")
  list(
    @Query("customer_record_id") customerRecordId: string | undefined,
    @Req() req: FastifyRequest,
  ): Promise<{ items: RecurringOut[] }> {
    return this.recurring.list(req.actor!, customerRecordId);
  }

  @Post()
  @HttpCode(201)
  @Operation("createRecurringOrder")
  create(@Body() body: RecurringCreateIn, @Req() req: FastifyRequest): Promise<RecurringOut> {
    return this.recurring.create(req.actor!, body);
  }

  @Get(":id")
  @HttpCode(200)
  @Operation("getRecurringOrder")
  get(@Param("id") id: string, @Req() req: FastifyRequest): Promise<RecurringDetailOut> {
    return this.recurring.get(req.actor!, id);
  }

  @Post(":id/stop")
  @HttpCode(200)
  @Operation("stopRecurringOrder")
  stop(@Param("id") id: string, @Req() req: FastifyRequest): Promise<RecurringOut> {
    return this.recurring.stop(req.actor!, id);
  }

  @Post(":id/days/:day/order")
  @HttpCode(201)
  @Operation("orderRecurringDay")
  order(
    @Param("id") id: string,
    @Param("day") day: string,
    @Body() body: RecurringDayOrderIn,
    @Req() req: FastifyRequest,
  ): Promise<OrderOut> {
    return this.recurring.order(req.actor!, id, day, body);
  }

  @Post(":id/days/:day/skip")
  @HttpCode(200)
  @Operation("skipRecurringDay")
  skip(
    @Param("id") id: string,
    @Param("day") day: string,
    @Req() req: FastifyRequest,
  ): Promise<RecurringOut> {
    return this.recurring.skip(req.actor!, id, day);
  }
}
