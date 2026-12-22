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
import { Operation } from "../http/operation.ts";
import { sendPdf } from "../invoices/documents.controller.ts";
import type { Lang } from "../invoices/documents.service.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  CodPayoutsService,
  type CodPayoutCreateIn,
  type CodPayoutListOut,
  type CodPayoutOut,
  type CodPayoutStatusOut,
  type CodPayoutTransferIn,
} from "./cod-payouts.service.ts";

type ListParams = {
  status?: CodPayoutStatusOut;
  payout_on?: string;
  company_id?: string;
  cursor?: string;
  limit?: number | string;
};

/** The COD payout routes (FIN-08, DR30). The guard has already checked the role, the key, the body and the id against the contract. */
@Controller("v1")
export class CodPayoutsController {
  constructor(@Inject(CodPayoutsService) private readonly payouts: CodPayoutsService) {}

  @Get("cod-payouts")
  @HttpCode(200)
  @Operation("listCodPayouts")
  listCodPayouts(
    @Query() query: ListParams,
    @Req() req: FastifyRequest,
  ): Promise<CodPayoutListOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.payouts.list(req.actor!, {
      status: query.status,
      payoutOn: query.payout_on,
      companyId: query.company_id,
      cursor: query.cursor,
      limit,
    });
  }

  @Post("cod-payouts")
  @HttpCode(201)
  @Operation("createCodPayout")
  createCodPayout(
    @Body() body: CodPayoutCreateIn,
    @Req() req: FastifyRequest,
  ): Promise<CodPayoutOut> {
    return this.payouts.create(req.actor!, body);
  }

  @Get("cod-payouts/:id")
  @HttpCode(200)
  @Operation("getCodPayout")
  getCodPayout(@Param("id") id: string, @Req() req: FastifyRequest): Promise<CodPayoutOut> {
    return this.payouts.get(req.actor!, id);
  }

  @Get("cod-payouts/:id/pdf")
  @HttpCode(200)
  @Operation("getCodPayoutPdf")
  async getCodPayoutPdf(
    @Param("id") id: string,
    @Query() query: { lang?: Lang },
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Buffer> {
    return sendPdf(reply, await this.payouts.pdf(req.actor!, id, query.lang ?? "fr"));
  }

  @Post("cod-payouts/:id/transfer")
  @HttpCode(200)
  @Operation("transferCodPayout")
  transferCodPayout(
    @Param("id") id: string,
    @Body() body: CodPayoutTransferIn,
    @Req() req: FastifyRequest,
  ): Promise<CodPayoutOut> {
    return this.payouts.transfer(req.actor!, id, body);
  }
}
