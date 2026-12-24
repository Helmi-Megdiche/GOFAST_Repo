import { Body, Controller, HttpCode, Inject, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import {
  AddressSearchService,
  type AddressSearchOut,
  type AddressSearchRequest,
} from "./service.ts";

/** CMD-02: public. The guard has already checked the body against the contract. */
@Controller("v1")
export class AddressSearchController {
  constructor(@Inject(AddressSearchService) private readonly searches: AddressSearchService) {}

  @Post("address-searches")
  @HttpCode(200)
  @Operation("createAddressSearch")
  createAddressSearch(
    @Body() body: AddressSearchRequest,
    @Req() req: FastifyRequest,
  ): Promise<AddressSearchOut> {
    return this.searches.search(body, { ip: req.ip });
  }
}
