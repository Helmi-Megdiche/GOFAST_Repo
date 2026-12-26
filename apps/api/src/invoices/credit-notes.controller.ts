import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { PROVISIONAL } from "../provisional.ts";
import { scopeOf } from "../http/idempotency.ts";
import { Operation } from "../http/operation.ts";
import {
  CreditNotesService,
  type CreditNoteCreateIn,
  type CreditNoteListOut,
  type CreditNoteOut,
  type CreditNoteStatusOut,
} from "./credit-notes.service.ts";

type ListParams = {
  invoice_id?: string;
  status?: CreditNoteStatusOut | CreditNoteStatusOut[];
  cursor?: string;
  limit?: number | string;
};

/** The credit note routes (FIN-04, R803). The guard has already checked the role, the key, the body and the id against the contract. */
@Controller("v1")
export class CreditNotesController {
  constructor(@Inject(CreditNotesService) private readonly notes: CreditNotesService) {}

  @Get("credit-notes")
  @HttpCode(200)
  @Operation("listCreditNotes")
  listCreditNotes(
    @Query() query: ListParams,
    @Req() req: FastifyRequest,
  ): Promise<CreditNoteListOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.notes.list(req.actor!, {
      invoiceId: query.invoice_id,
      status: query.status === undefined ? undefined : [query.status].flat(),
      cursor: query.cursor,
      limit,
    });
  }

  @Post("credit-notes")
  @HttpCode(201)
  @Operation("proposeCreditNote")
  proposeCreditNote(
    @Body() body: CreditNoteCreateIn,
    @Req() req: FastifyRequest,
  ): Promise<CreditNoteOut> {
    return this.notes.propose(req.actor!, body, scopeOf(req));
  }

  @Post("credit-notes/:id/approve")
  @HttpCode(200)
  @Operation("approveCreditNote")
  approveCreditNote(@Param("id") id: string, @Req() req: FastifyRequest): Promise<CreditNoteOut> {
    return this.notes.approve(req.actor!, id);
  }

  @Post("credit-notes/:id/issue")
  @HttpCode(200)
  @Operation("issueCreditNote")
  issueCreditNote(@Param("id") id: string, @Req() req: FastifyRequest): Promise<CreditNoteOut> {
    return this.notes.issue(req.actor!, id);
  }

  @Post("credit-notes/:id/resend")
  @HttpCode(200)
  @Operation("resendCreditNote")
  resendCreditNote(@Param("id") id: string, @Req() req: FastifyRequest): Promise<CreditNoteOut> {
    return this.notes.resend(req.actor!, id);
  }
}
