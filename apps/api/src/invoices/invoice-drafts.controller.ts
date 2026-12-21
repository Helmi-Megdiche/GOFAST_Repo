import { Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  InvoiceDraftsService,
  type InvoiceDraftDetailOut,
  type InvoiceDraftListOut,
  type InvoiceDraftStatusOut,
} from "./invoice-drafts.service.ts";
import type { InvoiceDetailOut } from "./invoices.service.ts";

type ListParams = {
  status?: InvoiceDraftStatusOut;
  period?: string;
  company_id?: string;
  cursor?: string;
  limit?: number | string;
};

/** The monthly invoice draft routes (FIN-02). The guard has already checked the role, the key, the parameters and the id against the contract. */
@Controller("v1")
export class InvoiceDraftsController {
  constructor(@Inject(InvoiceDraftsService) private readonly drafts: InvoiceDraftsService) {}

  @Get("invoice-drafts")
  @HttpCode(200)
  @Operation("listInvoiceDrafts")
  listInvoiceDrafts(
    @Query() query: ListParams,
    @Req() req: FastifyRequest,
  ): Promise<InvoiceDraftListOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.drafts.list(req.actor!, {
      status: query.status,
      period: query.period,
      companyId: query.company_id,
      cursor: query.cursor,
      limit,
    });
  }

  @Get("invoice-drafts/:id")
  @HttpCode(200)
  @Operation("getInvoiceDraft")
  getInvoiceDraft(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<InvoiceDraftDetailOut> {
    return this.drafts.get(req.actor!, id);
  }

  @Post("invoice-drafts/:id/issue")
  @HttpCode(200)
  @Operation("issueInvoiceDraft")
  issueInvoiceDraft(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<InvoiceDetailOut> {
    return this.drafts.issue(req.actor!, id);
  }
}
