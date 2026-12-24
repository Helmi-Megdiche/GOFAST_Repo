import { Controller, Get, Inject, Param, Req, Res } from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { OrderDriverService } from "./driver-view.service.ts";

type Schemas = components["schemas"];

/** SUI-06: where the driver of the customer's order is. The guard has checked the role and the path against the contract. */
@Controller("v1")
export class OrderDriverController {
  constructor(@Inject(OrderDriverService) private readonly drivers: OrderDriverService) {}

  @Get("orders/:id/driver")
  @Operation("getOrderDriver")
  getOrderDriver(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Schemas["DeliveryDriver"]> {
    // a live position: never kept by a cache (also set on the 404)
    void reply.header("Cache-Control", "no-store");
    return this.drivers.read(req.actor!, id);
  }
}
