import { Controller, Get, HttpCode, Inject, Param, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { PROVISIONAL } from "../provisional.ts";
import { Operation } from "../http/operation.ts";
import {
  InvoicesService,
  type InvoiceDetailOut,
  type InvoiceListOut,
  type InvoiceStatusOut,
  type InvoiceTotalsOut,
  type ElFatooraStatusOut,
} from "./invoices.service.ts";

type ListParams = {
  status?: InvoiceStatusOut | InvoiceStatusOut[];
  from?: string;
  to?: string;
  number?: string;
  customer_id?: string;
  customer_record_id?: string;
  overdue?: boolean | string;
  el_fatoora_status?: ElFatooraStatusOut | ElFatooraStatusOut[];
  cursor?: string;
  limit?: number | string;
};

/** The invoice routes (FIN-01, ESP-05). The guard has already checked the role, the parameters and the id against the contract. */
@Controller("v1")
export class InvoicesController {
  constructor(@Inject(InvoicesService) private readonly invoices: InvoicesService) {}

  @Get("invoices")
  @HttpCode(200)
  @Operation("listInvoices")
  listInvoices(@Query() query: ListParams, @Req() req: FastifyRequest): Promise<InvoiceListOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.invoices.list(req.actor!, {
      status: query.status === undefined ? undefined : [query.status].flat(),
      from: query.from,
      to: query.to,
      number: query.number,
      customerId: query.customer_id,
      customerRecordId: query.customer_record_id,
      overdue: query.overdue === undefined ? undefined : String(query.overdue) === "true",
      elFatooraStatus:
        query.el_fatoora_status === undefined ? undefined : [query.el_fatoora_status].flat(),
      cursor: query.cursor,
      limit,
    });
  }

  @Get("invoices/:id")
  @HttpCode(200)
  @Operation("getInvoice")
  getInvoice(@Param("id") id: string, @Req() req: FastifyRequest): Promise<InvoiceDetailOut> {
    return this.invoices.get(req.actor!, id);
  }

  @Get("invoice-totals")
  @HttpCode(200)
  @Operation("getInvoiceTotals")
  getInvoiceTotals(@Req() req: FastifyRequest): Promise<InvoiceTotalsOut> {
    return this.invoices.totals(req.actor!);
  }
}
