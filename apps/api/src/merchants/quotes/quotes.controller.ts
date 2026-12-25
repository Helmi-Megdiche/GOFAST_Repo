import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../../http/operation.ts";
import { sendPdf } from "../../invoices/documents.controller.ts";
import type { DocumentModel } from "../../invoices/documents/model.ts";
import { PROVISIONAL } from "../../provisional.ts";
import {
  MerchantQuotesService,
  type MerchantQuoteCloseIn,
  type MerchantQuoteContractIn,
  type MerchantQuoteCreateIn,
  type MerchantQuoteOut,
  type MerchantQuotePageOut,
  type MerchantQuoteStatusOut,
} from "./quotes.service.ts";

type ListParams = {
  status?: MerchantQuoteStatusOut | MerchantQuoteStatusOut[];
  ticket_ref?: string;
  cursor?: string;
  limit?: number | string;
};

/** The merchant quote routes (GES-10). The guard has already checked the role, the key, the body, the id and `lang` against the contract. */
@Controller("v1")
export class MerchantQuotesController {
  constructor(@Inject(MerchantQuotesService) private readonly quotes: MerchantQuotesService) {}

  @Get("merchant-quotes")
  @HttpCode(200)
  @Operation("listMerchantQuotes")
  listMerchantQuotes(
    @Query() query: ListParams,
    @Req() req: FastifyRequest,
  ): Promise<MerchantQuotePageOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.quotes.list(req.actor!, {
      status: query.status === undefined ? undefined : [query.status].flat(),
      ticketRef: query.ticket_ref,
      cursor: query.cursor,
      limit,
    });
  }

  @Get("merchant-quotes/:id")
  @HttpCode(200)
  @Operation("getMerchantQuote")
  getMerchantQuote(@Param("id") id: string, @Req() req: FastifyRequest): Promise<MerchantQuoteOut> {
    return this.quotes.get(req.actor!, id);
  }

  @Get("merchant-quotes/:id/pdf")
  @HttpCode(200)
  @Operation("getMerchantQuotePdf")
  async getMerchantQuotePdf(
    @Param("id") id: string,
    @Query() query: { lang?: DocumentModel["lang"] },
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Buffer> {
    return sendPdf(reply, await this.quotes.pdf(req.actor!, id, query.lang ?? "fr"));
  }

  @Post("merchant-quotes")
  @HttpCode(201)
  @Operation("createMerchantQuote")
  createMerchantQuote(
    @Body() body: MerchantQuoteCreateIn,
    @Req() req: FastifyRequest,
  ): Promise<MerchantQuoteOut> {
    return this.quotes.create(req.actor!, body);
  }

  @Post("merchant-quotes/:id/approve")
  @HttpCode(200)
  @Operation("approveMerchantQuote")
  approveMerchantQuote(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<MerchantQuoteOut> {
    return this.quotes.approve(req.actor!, id);
  }

  @Post("merchant-quotes/:id/close")
  @HttpCode(200)
  @Operation("closeMerchantQuote")
  closeMerchantQuote(
    @Param("id") id: string,
    @Body() body: MerchantQuoteCloseIn,
    @Req() req: FastifyRequest,
  ): Promise<MerchantQuoteOut> {
    return this.quotes.close(req.actor!, id, body);
  }

  @Post("merchant-quotes/:id/contract")
  @HttpCode(200)
  @Operation("contractMerchantQuote")
  contractMerchantQuote(
    @Param("id") id: string,
    @Body() body: MerchantQuoteContractIn,
    @Req() req: FastifyRequest,
  ): Promise<MerchantQuoteOut> {
    return this.quotes.contract(req.actor!, id, body);
  }
}
