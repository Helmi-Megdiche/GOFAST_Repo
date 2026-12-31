import type { components } from "@fastgo/contract";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Logger,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { sessionCookieOptions } from "../auth/sessions.ts";
import { describe } from "../http/error.filter.ts";
import { ApiError } from "../http/errors.ts";
import { GUEST_SESSIONS, type GuestSessions } from "./guest-sessions.ts";
import { Operation } from "../http/operation.ts";
import { pickLocale } from "../http/messages.ts";
import { sendPdf } from "../invoices/documents.controller.ts";
import { pdfFile, type Lang } from "../invoices/documents.service.ts";
import { slipModel } from "./slip.ts";
import { guestScopeFor, scopeOf } from "../http/idempotency.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  type CancelRequestIn,
  type CancelResultOut,
  type WeightPriceAnswerIn,
  type WeightPriceOut,
  type OrderCreate,
  type OrderListOut,
  type OrderDetailOut,
  type OrderEditIn,
  type OrderEditOut,
  type OrderOut,
  OrdersService,
  type RecipientDriverOut,
  type RecipientLinkOut,
  type RecipientLinkUpdateIn,
  type TrackingOut,
} from "./orders.service.ts";

type ListParams = {
  status?: string | string[];
  from?: string;
  to?: string;
  tracking?: string;
  weight_price?: "pending";
  parcel_status?: "delivery_failed";
  include_delivery_failed?: string;
  cursor?: string;
  limit?: number | string;
  // BO-03 (GH-221): the staff filters, as the query string gives them (the guard has checked them against the contract).
  q?: string;
  service?: string | string[];
  zone?: string;
  driver_id?: string;
  customer_record_id?: string;
  unassigned?: string;
  late?: string;
};

/** The guard validated `true` or `false`; the handler gets the string. */
const flag = (v: string | undefined): boolean | undefined =>
  v === undefined ? undefined : v === "true";

/** The orders of GH-22 (PR 4b-2a). The guard has already checked the role, the parameters and the body against the contract. */
@Controller("v1")
export class OrdersController {
  private readonly log = new Logger("orders");
  constructor(
    @Inject(OrdersService) private readonly orders: OrdersService,
    @Optional() @Inject(GUEST_SESSIONS) private readonly guests?: GuestSessions,
  ) {}

  @Post("orders")
  @HttpCode(201)
  @Operation("createOrder")
  async createOrder(
    @Body() body: OrderCreate,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<OrderOut> {
    if (req.actor)
      return this.orders.create(req.actor, body, {
        scope: scopeOf(req),
        guestScope: guestScopeFor(req),
      });
    // #181 (CMD-03): no session; the guard checked the Origin and the JSON body.
    const guests = this.guests;
    if (!guests) throw new ApiError("AUTH_REQUIRED");
    const { order, accountId, replay } = await this.orders.createAsGuest(body, {
      scope: scopeOf(req),
      locale: pickLocale(req.headers["accept-language"]),
    });
    // The stored answer belongs to the new account from now on (closing it erases it, RV-18).
    req.actor = { userId: accountId, accountId, role: "individual" };
    // R202: a replay answers the order again and opens no session, like the interceptor's stored answer (the contract:
    // "A replay sets none"). The way back is the password reset.
    if (replay) return order;
    // The order is committed: it is answered 201 whatever happens to the session. Without a cookie the person signs in
    // later through the password reset (the order's SMS gives the tracking number).
    try {
      void reply.setCookie(
        guests.cookieName,
        await guests.open(accountId),
        sessionCookieOptions(false),
      );
    } catch (error) {
      this.log.error(`guest session not opened after order ${order.id}: ${describe(error)}`);
    }
    return order;
  }

  @Get("orders")
  @HttpCode(200)
  @Operation("listOrders")
  listOrders(@Query() query: ListParams, @Req() req: FastifyRequest): Promise<OrderListOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.orders.list(req.actor!, {
      status: query.status === undefined ? undefined : [query.status].flat(),
      from: query.from,
      to: query.to,
      tracking: query.tracking,
      weight_price: query.weight_price,
      parcel_status: query.parcel_status,
      includeDeliveryFailed: flag(query.include_delivery_failed),
      cursor: query.cursor,
      limit,
      q: query.q,
      service: query.service === undefined ? undefined : [query.service].flat(),
      zone: query.zone,
      driver_id: query.driver_id,
      customer_record_id: query.customer_record_id,
      unassigned: flag(query.unassigned),
      late: flag(query.late),
    });
  }

  @Get("orders/:id")
  @HttpCode(200)
  @Operation("getOrder")
  getOrder(@Param("id") id: string, @Req() req: FastifyRequest): Promise<OrderDetailOut> {
    return this.orders.get(req.actor!, id);
  }

  /** CMD-06 (CLX1): the order slip. Same scope as getOrder (the service answers 404); made on each call, never stored. */
  @Get("orders/:id/slip")
  @HttpCode(200)
  @Operation("getOrderSlip")
  async getOrderSlip(
    @Param("id") id: string,
    @Query() query: { lang?: Lang },
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Buffer> {
    const order = await this.orders.get(req.actor!, id);
    return sendPdf(reply, await pdfFile(slipModel(order, query.lang ?? "fr")));
  }

  /** CMD-11: what a past order gives to a new one. */
  @Get("orders/:id/copy")
  @HttpCode(200)
  @Operation("getOrderCopy")
  getOrderCopy(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<components["schemas"]["OrderCopy"]> {
    return this.orders.copy(req.actor!, id);
  }

  @Post("orders/:id/cancel")
  @HttpCode(200)
  @Operation("cancelOrder")
  cancelOrder(
    @Param("id") id: string,
    @Body() body: CancelRequestIn,
    @Req() req: FastifyRequest,
  ): Promise<CancelResultOut> {
    return this.orders.cancel(req.actor!, id, body);
  }

  @Post("orders/:id/weight-price")
  @HttpCode(200)
  @Operation("answerWeightPrice")
  answerWeightPrice(
    @Param("id") id: string,
    @Body() body: WeightPriceAnswerIn,
    @Req() req: FastifyRequest,
  ): Promise<WeightPriceOut> {
    return this.orders.answerWeightPrice(req.actor!, id, body);
  }

  @Patch("orders/:id")
  @HttpCode(200)
  @Operation("editOrder")
  editOrder(
    @Param("id") id: string,
    @Body() body: OrderEditIn,
    @Req() req: FastifyRequest,
  ): Promise<OrderEditOut> {
    return this.orders.edit(req.actor!, id, body);
  }

  @Post("orders/:id/confirm")
  @HttpCode(200)
  @Operation("confirmOrder")
  confirmOrder(@Param("id") id: string, @Req() req: FastifyRequest): Promise<OrderOut> {
    return this.orders.confirm(req.actor!, id);
  }

  @Get("tracking/:number")
  @HttpCode(200)
  @Operation("getTracking")
  getTracking(@Param("number") number: string, @Req() req: FastifyRequest): Promise<TrackingOut> {
    return this.orders.tracking(number, pickLocale(req.headers["accept-language"]), { ip: req.ip });
  }

  @Get("recipient-links/:token")
  @HttpCode(200)
  @Operation("getRecipientLink")
  getRecipientLink(
    @Param("token") token: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<RecipientLinkOut> {
    // SUI-02: the answer holds the delivery codes: never kept by a cache (also set on the refusals, which hold nothing).
    void reply.header("Cache-Control", "no-store");
    return this.orders.recipientLink(token, { ip: req.ip });
  }

  @Get("recipient-links/:token/driver")
  @HttpCode(200)
  @Operation("getRecipientLinkDriver")
  getRecipientLinkDriver(
    @Param("token") token: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<RecipientDriverOut> {
    // SUI-06: a live position: never kept by a cache (also set on the refusals).
    void reply.header("Cache-Control", "no-store");
    return this.orders.recipientLinkDriver(token, { ip: req.ip });
  }

  @Patch("recipient-links/:token")
  @HttpCode(200)
  @Operation("updateRecipientLink")
  updateRecipientLink(
    @Param("token") token: string,
    @Body() body: RecipientLinkUpdateIn,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<RecipientLinkOut> {
    // SUI-03: the answer is the link with its codes: never kept by a cache (also set on the refusals).
    void reply.header("Cache-Control", "no-store");
    return this.orders.updateRecipientLink(token, body, { ip: req.ip });
  }
}
