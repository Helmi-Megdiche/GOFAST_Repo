import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Req,
  Res,
} from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { OrderChatService } from "./chat.service.ts";

type Schemas = components["schemas"];

/** ESP-07: the chat of a delivery, the customer's side and the driver's. The guard has checked the role, the path and the body. */
@Controller("v1")
export class OrderChatController {
  constructor(@Inject(OrderChatService) private readonly chat: OrderChatService) {}

  @Get("orders/:id/chat")
  @Operation("getOrderChat")
  getOrderChat(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Schemas["OrderChat"]> {
    // messages between two people: never kept by a cache (also set on the 404)
    void reply.header("Cache-Control", "no-store");
    return this.chat.readOrder(req.actor!, id);
  }

  @Put("orders/:id/chat/read")
  @HttpCode(204)
  @Operation("readOrderChat")
  readOrderChat(
    @Param("id") id: string,
    @Body() body: Schemas["ChatReadInput"],
    @Req() req: FastifyRequest,
  ): Promise<void> {
    return this.chat.markOrderRead(req.actor!, id, body.up_to);
  }

  @Post("orders/:id/chat/messages")
  @Operation("sendOrderChatMessage")
  sendOrderChatMessage(
    @Param("id") id: string,
    @Body() body: Schemas["ChatMessageInput"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["ChatMessageSent"]> {
    return this.chat.sendOrder(req.actor!, id, body.text);
  }

  @Get("missions/:id/chat")
  @Operation("getMissionChat")
  getMissionChat(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Schemas["MissionChat"]> {
    void reply.header("Cache-Control", "no-store");
    return this.chat.readMission(req.actor!, id);
  }

  @Put("missions/:id/chat/read")
  @HttpCode(204)
  @Operation("readMissionChat")
  readMissionChat(
    @Param("id") id: string,
    @Body() body: Schemas["ChatReadInput"],
    @Req() req: FastifyRequest,
  ): Promise<void> {
    return this.chat.markMissionRead(req.actor!, id, body.up_to);
  }

  @Post("missions/:id/chat/messages")
  @Operation("sendMissionChatMessage")
  sendMissionChatMessage(
    @Param("id") id: string,
    @Body() body: Schemas["ChatMessageInput"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["ChatMessageSent"]> {
    return this.chat.sendMission(req.actor!, id, body.text);
  }
}
