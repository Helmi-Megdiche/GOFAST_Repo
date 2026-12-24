import { Body, Controller, Get, Inject, Param, Put, Req } from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { OrderRatingsService } from "./ratings.service.ts";

type Schemas = components["schemas"];

/** ESP-07: the customer's rating of a delivery. The guard has checked the role, the path and the body against the contract. */
@Controller("v1")
export class OrderRatingsController {
  constructor(@Inject(OrderRatingsService) private readonly ratings: OrderRatingsService) {}

  @Get("orders/:id/rating")
  @Operation("getOrderRating")
  getOrderRating(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["OrderRating"]> {
    return this.ratings.read(req.actor!, id);
  }

  @Put("orders/:id/rating")
  @Operation("rateOrder")
  rateOrder(
    @Param("id") id: string,
    @Body() body: Schemas["OrderRatingInput"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["OrderRating"]> {
    return this.ratings.rate(req.actor!, id, body);
  }
}
