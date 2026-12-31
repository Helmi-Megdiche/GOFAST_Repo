import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
} from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { ApiError } from "../../http/errors.ts";
import { Operation } from "../../http/operation.ts";
import type { WeightPriceAnswerIn } from "../partner/partner-orders.service.ts";
import { webhookSigned } from "./auth.ts";
import type { ShopifySettings } from "./payload.ts";
import { type ShopifySend, ShopifyService } from "./service.ts";

/** PROVISIONAL (XC8 brief): a page of this list reads each delivery live, so it is short. */
const PAGE = 20;

/** What the webhook needs of the app; null when the app is not set up (every route then answers 503). */
export class ShopifySecret {
  constructor(readonly clientSecret: string | null) {}
}

/**
 * XC8 (PRO-08). The guard has read the shop from the Shopify ID token (503 when the app is not set up) and checked the body, ids and
 * query. The webhook is Shopify's: its signature is checked here, over the raw bytes `app.ts` kept, before anything is read.
 */
@Controller("v1/shopify")
export class ShopifyController {
  constructor(
    @Inject(ShopifyService) private readonly shopify: ShopifyService,
    @Inject(ShopifySecret) private readonly secret: ShopifySecret,
  ) {}

  @Get("shop")
  @HttpCode(200)
  @Operation("getShopifyShop")
  getShopifyShop(@Req() req: FastifyRequest) {
    return this.shopify.shop(req.shopifyShop!);
  }

  @Put("connection")
  @HttpCode(200)
  @Operation("connectShopifyShop")
  connectShopifyShop(@Body() body: { api_key: string }, @Req() req: FastifyRequest) {
    return this.shopify.connect(req.shopifyShop!, body.api_key);
  }

  @Delete("connection")
  @HttpCode(200)
  @Operation("disconnectShopifyShop")
  disconnectShopifyShop(@Req() req: FastifyRequest) {
    return this.shopify.disconnect(req.shopifyShop!);
  }

  @Put("settings")
  @HttpCode(200)
  @Operation("saveShopifySettings")
  saveShopifySettings(@Body() body: ShopifySettings, @Req() req: FastifyRequest) {
    return this.shopify.saveSettings(req.shopifyShop!, body);
  }

  @Get("orders")
  @HttpCode(200)
  @Operation("listShopifyOrders")
  listShopifyOrders(
    @Query() query: { cursor?: string; limit?: string },
    @Req() req: FastifyRequest,
  ) {
    const limit = Math.min(Math.max(Number(query.limit ?? PAGE), 1), PAGE);
    return this.shopify.list(req.shopifyShop!, { cursor: query.cursor, limit });
  }

  @Post("orders/:id/send")
  @HttpCode(200)
  @Operation("sendShopifyOrder")
  sendShopifyOrder(@Param("id") id: string, @Body() body: ShopifySend, @Req() req: FastifyRequest) {
    return this.shopify.send(req.shopifyShop!, id, body);
  }

  @Post("orders/:id/weight-price")
  @HttpCode(200)
  @Operation("answerShopifyWeightPrice")
  answerShopifyWeightPrice(
    @Param("id") id: string,
    @Body() body: WeightPriceAnswerIn,
    @Req() req: FastifyRequest,
  ) {
    return this.shopify.answerWeightPrice(req.shopifyShop!, id, body);
  }

  @Post("webhooks")
  @HttpCode(200)
  @Operation("receiveShopifyWebhook")
  async receiveShopifyWebhook(
    @Body() body: Record<string, unknown>,
    @Req() req: FastifyRequest,
  ): Promise<void> {
    if (!this.secret.clientSecret) throw new ApiError("PROVIDER_UNAVAILABLE");
    const header = (name: string) => {
      const value = req.headers[name];
      return typeof value === "string" ? value : undefined;
    };
    if (!webhookSigned(req.rawBody, header("x-shopify-hmac-sha256"), this.secret.clientSecret))
      throw new ApiError("AUTH_REQUIRED");
    await this.shopify.event({
      topic: header("x-shopify-topic"),
      shop: header("x-shopify-shop-domain"),
      triggeredAt: header("x-shopify-triggered-at"),
      body,
    });
  }
}
