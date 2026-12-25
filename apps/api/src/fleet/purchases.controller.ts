import type { components } from "@fastgo/contract";
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import { PurchasesService } from "./purchases.service.ts";

type Schemas = components["schemas"];
type Signed = NonNullable<FastifyRequest["actor"]>;

/** GES-10: the guard has checked the role, the key, the query and the body against the contract. */
@Controller("v1")
export class PurchasesController {
  constructor(@Inject(PurchasesService) private readonly purchases: PurchasesService) {}

  @Get("supplier-purchases")
  @HttpCode(200)
  @Operation("listSupplierPurchases")
  listSupplierPurchases(
    @Query()
    query: { q?: string; from?: string; to?: string; cursor?: string; limit?: number | string },
    @Req() req: FastifyRequest,
  ): Promise<Schemas["SupplierPurchaseList"]> {
    return this.purchases.list(req.actor as Signed, {
      q: query.q,
      from: query.from,
      to: query.to,
      cursor: query.cursor,
      limit: Math.min(
        Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
        PROVISIONAL.maxPageSize,
      ),
    });
  }

  @Post("supplier-purchases")
  @HttpCode(201)
  @Operation("createSupplierPurchase")
  createSupplierPurchase(
    @Body() body: Schemas["SupplierPurchaseCreate"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["SupplierPurchase"]> {
    return this.purchases.create(req.actor as Signed, body);
  }

  @Get("supplier-purchases/:id")
  @HttpCode(200)
  @Operation("getSupplierPurchase")
  getSupplierPurchase(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<Schemas["SupplierPurchase"]> {
    return this.purchases.get(req.actor as Signed, id);
  }

  @Patch("supplier-purchases/:id")
  @HttpCode(200)
  @Operation("updateSupplierPurchase")
  updateSupplierPurchase(
    @Param("id") id: string,
    @Body() body: Schemas["SupplierPurchaseChange"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["SupplierPurchase"]> {
    return this.purchases.update(req.actor as Signed, id, body);
  }

  @Delete("supplier-purchases/:id")
  @HttpCode(204)
  @Operation("removeSupplierPurchase")
  removeSupplierPurchase(@Param("id") id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.purchases.remove(req.actor as Signed, id);
  }
}
