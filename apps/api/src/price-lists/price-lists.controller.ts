import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  PriceListsService,
  type PriceListCreateIn,
  type PriceListOut,
  type PriceListPageOut,
  type PriceListStatusOut,
} from "./price-lists.service.ts";

type ListParams = {
  status?: PriceListStatusOut | PriceListStatusOut[];
  scope?: "general" | "contract";
  contract_id?: string;
  in_force?: string | boolean;
  cursor?: string;
  limit?: number | string;
};

/** The price grid routes (GES-01). The guard has already checked the role, the key, the body and the id against the contract. */
@Controller("v1")
export class PriceListsController {
  constructor(@Inject(PriceListsService) private readonly priceLists: PriceListsService) {}

  @Get("price-lists")
  @HttpCode(200)
  @Operation("listPriceLists")
  listPriceLists(
    @Query() query: ListParams,
    @Req() req: FastifyRequest,
  ): Promise<PriceListPageOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.priceLists.list(req.actor!, {
      status: query.status === undefined ? undefined : [query.status].flat(),
      scope: query.scope,
      contractId: query.contract_id,
      inForce: query.in_force === undefined ? undefined : String(query.in_force) === "true",
      cursor: query.cursor,
      limit,
    });
  }

  @Post("price-lists")
  @HttpCode(201)
  @Operation("createPriceList")
  createPriceList(
    @Body() body: PriceListCreateIn,
    @Req() req: FastifyRequest,
  ): Promise<PriceListOut> {
    return this.priceLists.create(req.actor!, body);
  }

  @Post("price-lists/:id/approve")
  @HttpCode(200)
  @Operation("approvePriceList")
  approvePriceList(@Param("id") id: string, @Req() req: FastifyRequest): Promise<PriceListOut> {
    return this.priceLists.approve(req.actor!, id);
  }
}
