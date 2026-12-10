import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import {
  ClaimsService,
  type TicketDetail,
  type TicketInput,
  type TicketMessage,
  type TicketMessageInput,
  type TicketSummary,
} from "./claims.service.ts";

/**
 * GH-24 (ESP-06): the client's claims. The guard has already checked the role (individual, merchant), the reference `{id}` and the body
 * against the contract, and replays a keyed request (R202).
 */
@Controller("v1/tickets")
export class ClaimsController {
  constructor(@Inject(ClaimsService) private readonly claims: ClaimsService) {}

  @Post()
  @HttpCode(201)
  @Operation("createTicket")
  create(@Body() body: TicketInput, @Req() req: FastifyRequest): Promise<{ ref: string }> {
    return this.claims.create(req.actor!, body);
  }

  @Get()
  @HttpCode(200)
  @Operation("listTickets")
  list(@Req() req: FastifyRequest): Promise<TicketSummary[]> {
    return this.claims.list(req.actor!);
  }

  @Get(":id")
  @HttpCode(200)
  @Operation("getTicket")
  get(@Param("id") id: string, @Req() req: FastifyRequest): Promise<TicketDetail> {
    return this.claims.get(req.actor!, id);
  }

  @Post(":id/messages")
  @HttpCode(201)
  @Operation("createTicketMessage")
  reply(
    @Param("id") id: string,
    @Body() body: TicketMessageInput,
    @Req() req: FastifyRequest,
  ): Promise<TicketMessage> {
    return this.claims.reply(req.actor!, id, body);
  }

  @Post(":id/reopen")
  @HttpCode(200)
  @Operation("reopenTicket")
  reopen(@Param("id") id: string, @Req() req: FastifyRequest): Promise<TicketSummary> {
    return this.claims.reopen(req.actor!, id);
  }
}
