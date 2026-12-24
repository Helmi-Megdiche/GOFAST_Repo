import { Controller, Get, HttpCode, Inject, Query, Req, Res } from "@nestjs/common";
import type { LedgerAccount, LedgerJournal } from "@fastgo/domain";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { LedgerService, type JournalOut, type LedgerOut } from "./ledger.service.ts";

type Params = { from: string; to: string; cursor?: string; limit?: number | string };

/** The page size of the contract's `limit`: PROVISIONAL default 20, maximum 100. */
const pageSize = (limit: Params["limit"]): number =>
  Math.min(Math.max(Number(limit ?? 20), 1), 100);

/** XA9 (GES-05, DR02): screen A24. The guard has already checked the role and the query against the contract. */
@Controller("v1")
export class LedgerController {
  constructor(@Inject(LedgerService) private readonly ledgers: LedgerService) {}

  @Get("accounting-journal")
  @HttpCode(200)
  @Operation("getAccountingJournal")
  async journal(
    @Query() query: Params & { journal?: LedgerJournal },
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<JournalOut> {
    const out = await this.ledgers.journal(req.actor!, {
      from: query.from,
      to: query.to,
      journal: query.journal,
      cursor: query.cursor,
      limit: pageSize(query.limit),
    });
    // Company figures and names of buyers: no copy is kept by the browser or a proxy.
    void reply.header("Cache-Control", "no-store");
    return out;
  }

  @Get("accounting-ledger")
  @HttpCode(200)
  @Operation("getAccountingLedger")
  async ledger(
    @Query() query: Params & { account: LedgerAccount },
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<LedgerOut> {
    const out = await this.ledgers.ledger(req.actor!, {
      from: query.from,
      to: query.to,
      account: query.account,
      cursor: query.cursor,
      limit: pageSize(query.limit),
    });
    void reply.header("Cache-Control", "no-store");
    return out;
  }
}
