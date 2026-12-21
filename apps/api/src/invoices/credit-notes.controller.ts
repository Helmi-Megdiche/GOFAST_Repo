import { Body, Controller, HttpCode, Inject, Param, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import {
  CreditNotesService,
  type CreditNoteCreateIn,
  type CreditNoteOut,
} from "./credit-notes.service.ts";

/** The credit note routes (FIN-04, R803). The guard has already checked the role, the key, the body and the id against the contract. */
@Controller("v1")
export class CreditNotesController {
  constructor(@Inject(CreditNotesService) private readonly notes: CreditNotesService) {}

  @Post("credit-notes")
  @HttpCode(201)
  @Operation("proposeCreditNote")
  proposeCreditNote(
    @Body() body: CreditNoteCreateIn,
    @Req() req: FastifyRequest,
  ): Promise<CreditNoteOut> {
    return this.notes.propose(req.actor!, body);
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
}
