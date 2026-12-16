import { Controller, Get, HttpCode, Inject, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { CustomersService, type CustomerLookupOut } from "./customers.service.ts";

/** BO-04 (GH-221): the lookup of the phone order. The guard has already checked the role and the phone against the contract. */
@Controller("v1")
export class CustomersController {
  constructor(@Inject(CustomersService) private readonly customers: CustomersService) {}

  @Get("customers")
  @HttpCode(200)
  @Operation("findCustomer")
  findCustomer(
    @Query() query: { phone: string },
    @Req() req: FastifyRequest,
  ): Promise<CustomerLookupOut> {
    return this.customers.find(req.actor!, query.phone);
  }
}
