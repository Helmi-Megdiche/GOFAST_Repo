import { Controller, Get, HttpCode, Inject, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  AuditService,
  type AuditFiltersOut,
  type AuditIntegrityOut,
  type AuditListOut,
  type AuditPeriod,
} from "./audit.service.ts";

type ListParams = {
  from?: string;
  to?: string;
  actor_id?: string;
  action?: string;
  entity?: string;
  entity_id?: string;
  cursor?: string;
  limit?: number | string;
};

/** The audit log (ADM1, DR35). The guard has already checked the role and the query against the contract. */
@Controller("v1")
export class AuditController {
  constructor(@Inject(AuditService) private readonly audit: AuditService) {}

  @Get("audit-events")
  @HttpCode(200)
  @Operation("listAuditEvents")
  listAuditEvents(@Query() query: ListParams, @Req() req: FastifyRequest): Promise<AuditListOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.audit.list(req.actor!, {
      from: query.from,
      to: query.to,
      actorId: query.actor_id,
      action: query.action,
      entity: query.entity,
      entityId: query.entity_id,
      cursor: query.cursor,
      limit,
    });
  }

  @Get("audit-events/filters")
  @HttpCode(200)
  @Operation("listAuditFilters")
  listAuditFilters(
    @Query() query: AuditPeriod,
    @Req() req: FastifyRequest,
  ): Promise<AuditFiltersOut> {
    return this.audit.filters(req.actor!, { from: query.from, to: query.to });
  }

  @Get("audit-events/integrity")
  @HttpCode(200)
  @Operation("getAuditIntegrity")
  getAuditIntegrity(@Req() req: FastifyRequest): Promise<AuditIntegrityOut> {
    return this.audit.integrity(req.actor!);
  }
}
