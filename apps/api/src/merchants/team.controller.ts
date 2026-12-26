import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
} from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import {
  type PickupPoint,
  type PickupPointIn,
  type TeamInviteIn,
  type TeamMember,
  type TeamRole,
  TeamService,
} from "./team.service.ts";

/** MER6 (PRO-01, PRO-03, EX12). The guard has already checked the role, the key, the body and the ids against the contract. */
@Controller("v1/me")
export class TeamController {
  constructor(@Inject(TeamService) private readonly team: TeamService) {}

  @Get("team")
  @HttpCode(200)
  @Operation("listTeamMembers")
  listTeamMembers(@Req() req: FastifyRequest): Promise<TeamMember[]> {
    return this.team.list(req.actor!);
  }

  @Post("team")
  @HttpCode(201)
  @Operation("inviteTeamMember")
  inviteTeamMember(@Body() body: TeamInviteIn, @Req() req: FastifyRequest): Promise<TeamMember> {
    return this.team.invite(req.actor!, body);
  }

  @Patch("team/:account_id")
  @HttpCode(200)
  @Operation("updateTeamMember")
  updateTeamMember(
    @Param("account_id") accountId: string,
    @Body() body: { role: TeamRole },
    @Req() req: FastifyRequest,
  ): Promise<TeamMember> {
    return this.team.setRole(req.actor!, accountId, body.role);
  }

  @Delete("team/:account_id")
  @HttpCode(204)
  @Operation("removeTeamMember")
  removeTeamMember(
    @Param("account_id") accountId: string,
    @Req() req: FastifyRequest,
  ): Promise<void> {
    return this.team.remove(req.actor!, accountId);
  }

  @Get("pickup-points")
  @HttpCode(200)
  @Operation("listPickupPoints")
  listPickupPoints(@Req() req: FastifyRequest): Promise<PickupPoint[]> {
    return this.team.listPoints(req.actor!);
  }

  @Post("pickup-points")
  @HttpCode(201)
  @Operation("createPickupPoint")
  createPickupPoint(@Body() body: PickupPointIn, @Req() req: FastifyRequest): Promise<PickupPoint> {
    return this.team.createPoint(req.actor!, body);
  }

  @Patch("pickup-points/:id")
  @HttpCode(200)
  @Operation("updatePickupPoint")
  updatePickupPoint(
    @Param("id") id: string,
    @Body() body: PickupPointIn,
    @Req() req: FastifyRequest,
  ): Promise<PickupPoint> {
    return this.team.updatePoint(req.actor!, id, body);
  }

  @Post("pickup-points/:id/default")
  @HttpCode(204)
  @Operation("setDefaultPickupPoint")
  setDefaultPickupPoint(@Param("id") id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.team.setDefaultPoint(req.actor!, id);
  }

  @Delete("pickup-points/:id")
  @HttpCode(204)
  @Operation("deletePickupPoint")
  deletePickupPoint(@Param("id") id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.team.deletePoint(req.actor!, id);
  }
}
