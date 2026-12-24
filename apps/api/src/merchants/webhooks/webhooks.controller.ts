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
import type { components } from "@fastgo/contract";
import type { FastifyRequest } from "fastify";
import { Operation } from "../../http/operation.ts";
import { keyModeOf } from "../partner/partner-keys.ts";
import { type WebhookCreatedOut, type WebhookOut, WebhooksService } from "./webhooks.service.ts";

/** XA4 (PRO-07, screen P08), the merchant space. The guard has checked the role (merchant), the body and the ids against the contract. */
@Controller("v1/me")
export class WebhooksController {
  constructor(@Inject(WebhooksService) private readonly webhooks: WebhooksService) {}

  @Get("webhooks")
  @HttpCode(200)
  @Operation("listWebhooks")
  listWebhooks(@Req() req: FastifyRequest): Promise<WebhookOut[]> {
    return this.webhooks.list(req.actor!, null);
  }

  /** The only answer that holds a secret: no cache keeps it. */
  @Post("webhooks")
  @HttpCode(201)
  @Header("Cache-Control", "no-store")
  @Operation("createWebhook")
  createWebhook(
    @Body() body: components["schemas"]["WebhookInput"],
    @Req() req: FastifyRequest,
  ): Promise<WebhookCreatedOut> {
    return this.webhooks.create(req.actor!, body.mode, body.url);
  }

  @Delete("webhooks/:id")
  @HttpCode(204)
  @Operation("deleteWebhook")
  deleteWebhook(@Param("id") id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.webhooks.remove(req.actor!, id, null);
  }
}

/** XA4 (PRO-07, EX13), with an API key: the environment is the key's. */
@Controller("v1/partner")
export class PartnerWebhooksController {
  constructor(@Inject(WebhooksService) private readonly webhooks: WebhooksService) {}

  @Get("webhooks")
  @HttpCode(200)
  @Operation("listPartnerWebhooks")
  listPartnerWebhooks(@Req() req: FastifyRequest): Promise<WebhookOut[]> {
    return this.webhooks.list(req.actor!, keyModeOf(req.actor!));
  }

  @Post("webhooks")
  @HttpCode(201)
  @Header("Cache-Control", "no-store")
  @Operation("createPartnerWebhook")
  createPartnerWebhook(
    @Body() body: components["schemas"]["PartnerWebhookInput"],
    @Req() req: FastifyRequest,
  ): Promise<WebhookCreatedOut> {
    return this.webhooks.create(req.actor!, keyModeOf(req.actor!), body.url);
  }

  @Delete("webhooks/:id")
  @HttpCode(204)
  @Operation("deletePartnerWebhook")
  deletePartnerWebhook(@Param("id") id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.webhooks.remove(req.actor!, id, keyModeOf(req.actor!));
  }
}
