import { Controller, Get, HttpCode, Inject, Param, Query, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { InvoiceDocumentsService, type Lang, type PdfFile } from "./documents.service.ts";

type LangParams = { lang?: Lang };

export const sendPdf = (reply: FastifyReply, { fileName, pdf }: PdfFile): Buffer => {
  void reply.header("Content-Type", "application/pdf");
  void reply.header("Content-Disposition", `attachment; filename="${fileName}"`);
  void reply.header("Cache-Control", "no-store");
  return pdf;
};

/** INV7 (ESP-05): the PDFs. The guard has already checked the role, the id and `lang` against the contract. */
@Controller("v1")
export class InvoiceDocumentsController {
  constructor(
    @Inject(InvoiceDocumentsService) private readonly documents: InvoiceDocumentsService,
  ) {}

  @Get("invoices/:id/pdf")
  @HttpCode(200)
  @Operation("getInvoicePdf")
  async getInvoicePdf(
    @Param("id") id: string,
    @Query() query: LangParams,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Buffer> {
    return sendPdf(reply, await this.documents.invoice(req.actor!, id, query.lang ?? "fr"));
  }

  @Get("invoices/:id/receipt")
  @HttpCode(200)
  @Operation("getInvoiceReceipt")
  async getInvoiceReceipt(
    @Param("id") id: string,
    @Query() query: LangParams,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Buffer> {
    return sendPdf(reply, await this.documents.receipt(req.actor!, id, query.lang ?? "fr"));
  }

  @Get("credit-notes/:id/pdf")
  @HttpCode(200)
  @Operation("getCreditNotePdf")
  async getCreditNotePdf(
    @Param("id") id: string,
    @Query() query: LangParams,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Buffer> {
    return sendPdf(reply, await this.documents.creditNote(req.actor!, id, query.lang ?? "fr"));
  }
}
