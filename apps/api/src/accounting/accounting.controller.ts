import { Controller, Get, HttpCode, Inject, Query, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import type { AccountingExportKind } from "./accounting-csv.ts";
import { AccountingService } from "./accounting.service.ts";

type ExportParams = { kind: AccountingExportKind; from: string; to: string };

/** INV6 (FIN-09, DR26): the accountant export. The guard has already checked the role and the query against the contract. */
@Controller("v1")
export class AccountingController {
  constructor(@Inject(AccountingService) private readonly accounting: AccountingService) {}

  @Get("accounting-export")
  @HttpCode(200)
  @Operation("exportAccounting")
  async exportAccounting(
    @Query() query: ExportParams,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<string> {
    const { fileName, csv } = await this.accounting.export(req.actor!, {
      kind: query.kind,
      from: query.from,
      to: query.to,
    });
    void reply.header("Content-Type", "text/csv; charset=utf-8");
    void reply.header("Content-Disposition", `attachment; filename="${fileName}"`);
    void reply.header("Cache-Control", "no-store");
    return csv;
  }
}
