import { Body, Controller, Delete, Get, HttpCode, Inject, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PushService, type PushSubscriptionIn } from "./push.service.ts";

/** FE-13: the notifications of the signed-in private customer. The endpoint is a secret: it is in the body, never in the address. */
@Controller("v1/me/push-subscriptions")
export class PushController {
  constructor(@Inject(PushService) private readonly push: PushService) {}

  @Get()
  @HttpCode(200)
  @Operation("getMyPushSettings")
  getMyPushSettings(): { public_key: string | null } {
    return this.push.settings();
  }

  @Post()
  @HttpCode(204)
  @Operation("createMyPushSubscription")
  createMyPushSubscription(
    @Body() body: PushSubscriptionIn,
    @Req() req: FastifyRequest,
  ): Promise<void> {
    return this.push.subscribe(req.actor!, body);
  }

  @Delete()
  @HttpCode(204)
  @Operation("deleteMyPushSubscription")
  deleteMyPushSubscription(
    @Body() body: { endpoint: string },
    @Req() req: FastifyRequest,
  ): Promise<void> {
    return this.push.unsubscribe(req.actor!, body.endpoint);
  }
}

/** APP-04: the Android app of a signed-in private customer. The token is a secret: in the body, never in the address. */
@Controller("v1/me/push-devices")
export class PushDeviceController {
  constructor(@Inject(PushService) private readonly push: PushService) {}

  @Get()
  @HttpCode(200)
  @Operation("getMyPushDeviceSettings")
  getMyPushDeviceSettings(): { available: boolean } {
    return this.push.appSettings();
  }

  @Post()
  @HttpCode(204)
  @Operation("createMyPushDevice")
  createMyPushDevice(@Body() body: { token: string }, @Req() req: FastifyRequest): Promise<void> {
    return this.push.registerDevice(req.actor!, body.token);
  }

  @Delete()
  @HttpCode(204)
  @Operation("deleteMyPushDevice")
  deleteMyPushDevice(@Body() body: { token: string }, @Req() req: FastifyRequest): Promise<void> {
    return this.push.unsubscribe(req.actor!, body.token);
  }
}
