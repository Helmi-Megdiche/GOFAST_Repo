import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { scopeOf } from "../../http/idempotency.ts";
import { Operation } from "../../http/operation.ts";
import { OrderImportsService, type ImportFields, type ImportOut } from "./imports.service.ts";

/** MER5 (PRO-02, EX08). The guard has checked the role (merchant), the key and the text fields against the contract. */
@Controller("v1")
export class OrderImportsController {
  constructor(@Inject(OrderImportsService) private readonly imports: OrderImportsService) {}

  @Post("order-imports")
  @HttpCode(201)
  @Operation("createOrderImport")
  createOrderImport(@Body() body: ImportFields, @Req() req: FastifyRequest): Promise<ImportOut> {
    // the guard requires the key of a keyed route, so there is a scope
    return this.imports.create(req.actor!, body, req.uploads ?? [], scopeOf(req)!);
  }

  @Get("order-imports/:id")
  @HttpCode(200)
  @Operation("getOrderImport")
  getOrderImport(@Param("id") id: string, @Req() req: FastifyRequest): Promise<ImportOut> {
    return this.imports.get(req.actor!, id);
  }
}
