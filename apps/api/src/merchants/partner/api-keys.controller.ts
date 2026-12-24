import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
} from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../../http/operation.ts";
import {
  type ApiKeyCreatedOut,
  type ApiKeyIn,
  type ApiKeyOut,
  ApiKeysService,
} from "./api-keys.service.ts";
import { PartnerOrdersRepo } from "./partner-orders.repo.ts";
import type { PartnerOrderOut } from "./partner-orders.service.ts";

/** XA3 (PRO-07, screen P08). The guard has checked the role (merchant), the body and the ids against the contract. */
@Controller("v1/me")
export class ApiKeysController {
  constructor(
    @Inject(ApiKeysService) private readonly keys: ApiKeysService,
    @Inject(PartnerOrdersRepo) private readonly testOrders: PartnerOrdersRepo,
  ) {}

  @Get("api-keys")
  @HttpCode(200)
  @Operation("listApiKeys")
  listApiKeys(@Req() req: FastifyRequest): Promise<ApiKeyOut[]> {
    return this.keys.list(req.actor!);
  }

  /** The only answer that holds a key: no cache keeps it. */
  @Post("api-keys")
  @HttpCode(201)
  @Header("Cache-Control", "no-store")
  @Operation("createApiKey")
  createApiKey(@Body() body: ApiKeyIn, @Req() req: FastifyRequest): Promise<ApiKeyCreatedOut> {
    return this.keys.create(req.actor!, body);
  }

  @Delete("api-keys/:id")
  @HttpCode(204)
  @Operation("revokeApiKey")
  revokeApiKey(@Param("id") id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.keys.revoke(req.actor!, id);
  }

  @Get("test-orders")
  @HttpCode(200)
  @Operation("listTestOrders")
  listTestOrders(@Req() req: FastifyRequest): Promise<PartnerOrderOut[]> {
    return this.testOrders.latest(req.actor!);
  }
}
