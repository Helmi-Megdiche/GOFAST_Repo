import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  BankService,
  type BankCandidateListOut,
  type BankImportIn,
  type BankLineListOut,
  type BankLineOut,
  type BankLineQuery,
  type BankStatementImportedOut,
  type BankStatementListOut,
} from "./bank.service.ts";

const pageLimit = (limit?: number | string): number =>
  Math.min(Math.max(Number(limit ?? PROVISIONAL.pageSize), 1), PROVISIONAL.maxPageSize);

/** The bank statement routes (FIN-11, DR26). The guard has already checked the role, the parameters, the body and the Idempotency-Key. */
@Controller("v1")
export class BankController {
  constructor(@Inject(BankService) private readonly bank: BankService) {}

  @Get("bank-statements")
  @HttpCode(200)
  @Operation("listBankStatements")
  listBankStatements(
    @Query() query: { cursor?: string; limit?: number | string },
    @Req() req: FastifyRequest,
  ): Promise<BankStatementListOut> {
    return this.bank.statements(req.actor!, {
      cursor: query.cursor,
      limit: pageLimit(query.limit),
    });
  }

  @Post("bank-statements")
  @HttpCode(201)
  @Operation("importBankStatement")
  importBankStatement(
    @Body() body: BankImportIn,
    @Req() req: FastifyRequest,
  ): Promise<BankStatementImportedOut> {
    return this.bank.import(req.actor!, body);
  }

  @Delete("bank-statements/:id")
  @HttpCode(204)
  @Operation("removeBankStatement")
  removeBankStatement(@Param("id") id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.bank.remove(req.actor!, id);
  }

  @Get("bank-lines")
  @HttpCode(200)
  @Operation("listBankLines")
  listBankLines(
    @Query() query: Omit<BankLineQuery, "limit"> & { limit?: number | string },
    @Req() req: FastifyRequest,
  ): Promise<BankLineListOut> {
    return this.bank.lines(req.actor!, { ...query, limit: pageLimit(query.limit) });
  }

  @Get("bank-lines/:id/candidates")
  @HttpCode(200)
  @Operation("listBankLineCandidates")
  listBankLineCandidates(
    @Param("id") id: string,
    @Query() query: { q?: string },
    @Req() req: FastifyRequest,
  ): Promise<BankCandidateListOut> {
    return this.bank.candidates(req.actor!, id, query.q);
  }

  @Post("bank-lines/:id/match")
  @HttpCode(200)
  @Operation("matchBankLine")
  matchBankLine(
    @Param("id") id: string,
    @Body() body: { payment_ids: string[] },
    @Req() req: FastifyRequest,
  ): Promise<BankLineOut> {
    return this.bank.match(req.actor!, id, body.payment_ids);
  }

  @Post("bank-lines/:id/set-aside")
  @HttpCode(200)
  @Operation("setAsideBankLine")
  setAsideBankLine(
    @Param("id") id: string,
    @Body() body: { reason: string },
    @Req() req: FastifyRequest,
  ): Promise<BankLineOut> {
    return this.bank.setAside(req.actor!, id, body.reason);
  }

  @Post("bank-lines/:id/reopen")
  @HttpCode(200)
  @Operation("reopenBankLine")
  reopenBankLine(@Param("id") id: string, @Req() req: FastifyRequest): Promise<BankLineOut> {
    return this.bank.reopen(req.actor!, id);
  }
}
