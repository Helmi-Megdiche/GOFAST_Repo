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
import { PROVISIONAL } from "../provisional.ts";
import {
  CampaignsService,
  type CampaignAudience,
  type CampaignCreateIn,
  type CampaignOut,
  type CampaignPageOut,
  type CampaignReachOut,
} from "./campaigns.service.ts";

/** The campaign routes (BO-18). The guard has already checked the role, the key, the body and the id against the contract. */
@Controller("v1")
export class CampaignsController {
  constructor(@Inject(CampaignsService) private readonly campaigns: CampaignsService) {}

  @Get("campaigns")
  @HttpCode(200)
  @Operation("listCampaigns")
  listCampaigns(
    @Query() query: { cursor?: string; limit?: number | string },
    @Req() req: FastifyRequest,
  ): Promise<CampaignPageOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.campaigns.list(req.actor!, { cursor: query.cursor, limit });
  }

  @Post("campaigns")
  @HttpCode(201)
  @Operation("createCampaign")
  createCampaign(@Body() body: CampaignCreateIn, @Req() req: FastifyRequest): Promise<CampaignOut> {
    return this.campaigns.create(req.actor!, body);
  }

  @Get("campaigns/audience")
  @HttpCode(200)
  @Operation("getCampaignReach")
  getCampaignReach(
    @Query() query: { audience: CampaignAudience },
    @Req() req: FastifyRequest,
  ): Promise<CampaignReachOut> {
    return this.campaigns.reach(req.actor!, query.audience);
  }

  @Post("campaigns/:id/approve")
  @HttpCode(200)
  @Operation("approveCampaign")
  approveCampaign(@Param("id") id: string, @Req() req: FastifyRequest): Promise<CampaignOut> {
    return this.campaigns.approve(req.actor!, id);
  }

  @Post("campaigns/:id/stop")
  @HttpCode(200)
  @Operation("stopCampaign")
  stopCampaign(@Param("id") id: string, @Req() req: FastifyRequest): Promise<CampaignOut> {
    return this.campaigns.stop(req.actor!, id);
  }

  @Post("offer-opt-outs")
  @HttpCode(204)
  @Operation("createOfferOptOut")
  createOfferOptOut(@Body() body: { token: string }, @Req() req: FastifyRequest): Promise<void> {
    return this.campaigns.optOut(body.token, req.ip);
  }

  /** The address of the `List-Unsubscribe` header, opened: the page of the site, which asks. Nothing is written. */
  @Get("offer-opt-outs/:token")
  @HttpCode(303)
  @Operation("openOfferOptOut")
  openOfferOptOut(
    @Param("token") token: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): void {
    void reply.header("location", `/stop/${token}`);
  }

  @Post("offer-opt-outs/:token")
  @HttpCode(204)
  @Operation("oneClickOfferOptOut")
  oneClickOfferOptOut(@Param("token") token: string, @Req() req: FastifyRequest): Promise<void> {
    return this.campaigns.oneClickOptOut(token, req.ip);
  }
}
