import {
  Body,
  Controller,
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
import {
  type QueueFilters,
  StaffClaimsService,
  type StaffTicket,
  type TicketAssignee,
  type TicketQueuePage,
  type TicketTemplate,
  type TicketTemplateCreate,
  type TicketTemplateUpdate,
  type TicketUpdate,
} from "./staff-claims.service.ts";

/**
 * BO-12: the staff claim routes. The guard has already checked the role, the query, the path and the body against the contract. The two
 * POSTs shared with customers are in `ClaimsController`.
 */
@Controller("v1")
export class StaffClaimsController {
  constructor(@Inject(StaffClaimsService) private readonly claims: StaffClaimsService) {}

  @Get("tickets/queue")
  @HttpCode(200)
  @Operation("listTicketQueue")
  queue(
    @Query() query: Partial<QueueFilters> & { cursor?: string },
    @Req() req: FastifyRequest,
  ): Promise<TicketQueuePage> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.claims.queue(req.actor!, { ...query, view: query.view ?? "open", limit });
  }

  @Get("tickets/assignees")
  @HttpCode(200)
  @Operation("listTicketAssignees")
  assignees(@Req() req: FastifyRequest): Promise<TicketAssignee[]> {
    return this.claims.assignees(req.actor!);
  }

  @Get("tickets/:id/staff-view")
  @HttpCode(200)
  @Operation("getStaffTicket")
  get(@Param("id") id: string, @Req() req: FastifyRequest): Promise<StaffTicket> {
    return this.claims.get(req.actor!, id);
  }

  @Patch("tickets/:id")
  @HttpCode(200)
  @Operation("updateTicket")
  update(
    @Param("id") id: string,
    @Body() body: TicketUpdate,
    @Req() req: FastifyRequest,
  ): Promise<StaffTicket> {
    return this.claims.update(req.actor!, id, body);
  }

  @Get("ticket-templates")
  @HttpCode(200)
  @Operation("listTicketTemplates")
  templates(@Req() req: FastifyRequest): Promise<TicketTemplate[]> {
    return this.claims.templates(req.actor!);
  }

  @Post("ticket-templates")
  @HttpCode(201)
  @Operation("createTicketTemplate")
  createTemplate(
    @Body() body: TicketTemplateCreate,
    @Req() req: FastifyRequest,
  ): Promise<TicketTemplate> {
    return this.claims.createTemplate(req.actor!, body);
  }

  @Patch("ticket-templates/:id")
  @HttpCode(200)
  @Operation("updateTicketTemplate")
  updateTemplate(
    @Param("id") id: string,
    @Body() body: TicketTemplateUpdate,
    @Req() req: FastifyRequest,
  ): Promise<TicketTemplate> {
    return this.claims.updateTemplate(req.actor!, id, body);
  }
}
