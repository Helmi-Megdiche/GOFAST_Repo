import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Optional,
  Param,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { customerRefused, type StaffAccess, staffRefused } from "../http/door.ts";
import { Operation } from "../http/operation.ts";
import { SessionResolver } from "../http/session.ts";
import { STAFF_ACCESS } from "../http/tokens.ts";
import {
  type CatalogOut,
  type HeadOfficeOut,
  type Ctx,
  PricingService,
  type QuoteOut,
  type QuoteRequest,
  type ZoneCheckOut,
  type ZoneCheckRequest,
  type ZoneOutlinesOut,
} from "./pricing.service.ts";

const base = (req: FastifyRequest): Ctx => ({ ip: req.ip, requestId: String(req.id) });

/** The public pricing routes (issue #10, FE-10). The guard has already checked the body against the contract. */
@Controller("v1")
export class PricingController {
  constructor(
    @Inject(PricingService) private readonly pricing: PricingService,
    @Inject(SessionResolver) private readonly sessions: SessionResolver,
    @Optional() @Inject(STAFF_ACCESS) private readonly staffAccess: StaffAccess = "any",
  ) {}

  /**
   * GH-161 point 5: these routes are public, so the guard reads no session. A signed-in caller is counted by account and priced on its grid;
   * if the session store fails the caller is counted by address, and the route still answers.
   */
  private async ctxOf(req: FastifyRequest): Promise<Ctx> {
    const ctx = base(req);
    try {
      const actor = await this.sessions.resolve({
        cookies: (req.cookies ?? {}) as Record<string, string | undefined>,
        bearer: null,
        accepts: [],
      });
      // T60, SEC5: a session at the wrong door is priced and counted as a visitor.
      if (
        !actor ||
        staffRefused(this.staffAccess, actor.role, req.headers) ||
        customerRefused(actor.role, req.headers)
      )
        return ctx;
      return { ...ctx, accountId: actor.accountId, actor };
    } catch {
      return ctx;
    }
  }

  @Get("services")
  @HttpCode(200)
  @Operation("listServices")
  async listServices(
    @Req() req: FastifyRequest,
    @Query("customer_id") customerId?: string,
  ): Promise<CatalogOut> {
    // R206: a signed-in merchant sees the services and prices of its grid; the staff those of `customer_id`.
    return this.pricing.listServices((await this.ctxOf(req)).actor, customerId);
  }

  @Get("head-office")
  @HttpCode(200)
  @Operation("getHeadOffice")
  getHeadOffice(): Promise<HeadOfficeOut> {
    return this.pricing.headOffice();
  }

  @Get("zone-outlines")
  @HttpCode(200)
  @Operation("listZoneOutlines")
  async listZoneOutlines(@Req() req: FastifyRequest): Promise<ZoneOutlinesOut> {
    return this.pricing.listZoneOutlines(await this.ctxOf(req));
  }

  @Post("zone-checks")
  @HttpCode(200)
  @Operation("createZoneCheck")
  async createZoneCheck(
    @Body() body: ZoneCheckRequest,
    @Req() req: FastifyRequest,
  ): Promise<ZoneCheckOut> {
    return this.pricing.createZoneCheck(body, await this.ctxOf(req));
  }

  @Post("quotes")
  @HttpCode(201)
  @Operation("createQuote")
  async createQuote(@Body() body: QuoteRequest, @Req() req: FastifyRequest): Promise<QuoteOut> {
    return this.pricing.createQuote(body, await this.ctxOf(req));
  }

  @Get("quotes/:id")
  @HttpCode(200)
  @Operation("getQuote")
  getQuote(@Param("id") id: string): Promise<QuoteOut> {
    return this.pricing.getQuote(id);
  }
}
