import { Body, Controller, Get, HttpCode, Inject, Post, Query, Req } from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { CustomersService, type CustomerLookupOut } from "./customers.service.ts";

type Schemas = components["schemas"];

/** BO-04 (GH-221): the lookup and the new caller of the phone order. The guard has already checked the role and the input against the contract. */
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

  @Post("customer-phone-checks")
  @HttpCode(202)
  @Operation("sendCustomerPhoneCode")
  sendCustomerPhoneCode(
    @Body() body: Schemas["CustomerPhoneCodeRequest"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["PhoneCheckSent"]> {
    return this.customers.sendPhoneCode(req.actor!, body);
  }

  @Post("customer-phone-checks/verify")
  @HttpCode(200)
  @Operation("verifyCustomerPhoneCode")
  verifyCustomerPhoneCode(
    @Body() body: Schemas["CustomerPhoneCodeVerify"],
    @Req() req: FastifyRequest,
  ): Promise<CustomerLookupOut> {
    return this.customers.verifyPhoneCode(req.actor!, body);
  }
}
