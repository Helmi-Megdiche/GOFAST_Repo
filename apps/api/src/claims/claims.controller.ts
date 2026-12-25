import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  ClaimsService,
  type TicketDetail,
  type TicketInput,
  type TicketList,
  type TicketMessage,
  type TicketMessageInput,
  type TicketSummary,
} from "./claims.service.ts";
import { StaffClaimsService } from "./staff-claims.service.ts";

const CUSTOMERS: readonly string[] = ["individual", "merchant"];

/**
 * GH-24 (ESP-06): the client's claims. The guard has already checked the role, the reference `{id}` and the body against the contract, and
 * replays a keyed request (R202). The two POSTs are also the staff's (BO-12): their calls go to the staff service.
 */
@Controller("v1/tickets")
export class ClaimsController {
  constructor(
    @Inject(ClaimsService) private readonly claims: ClaimsService,
    @Inject(StaffClaimsService) private readonly staff: StaffClaimsService,
  ) {}

  private writer(req: FastifyRequest): ClaimsService | StaffClaimsService {
    return CUSTOMERS.includes(req.actor!.role) ? this.claims : this.staff;
  }

  @Post()
  @HttpCode(201)
  @Operation("createTicket")
  create(@Body() body: TicketInput, @Req() req: FastifyRequest): Promise<{ ref: string }> {
    return this.writer(req).create(req.actor!, body);
  }

  @Get()
  @HttpCode(200)
  @Operation("listTickets")
  list(
    @Query() query: { limit?: string; cursor?: string },
    @Req() req: FastifyRequest,
  ): Promise<TicketList> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.claims.list(req.actor!, { limit, cursor: query.cursor });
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
    return this.writer(req).reply(req.actor!, id, body);
  }

  @Post(":id/reopen")
  @HttpCode(200)
  @Operation("reopenTicket")
  reopen(@Param("id") id: string, @Req() req: FastifyRequest): Promise<TicketSummary> {
    return this.claims.reopen(req.actor!, id);
  }
}
