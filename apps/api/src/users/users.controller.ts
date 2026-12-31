import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  type InvitationSetup,
  type RoleChange,
  type RoleChangePage,
  type RoleChangeStatus,
  type StaffRole,
  type StaffUser,
  type StaffUserCreate,
  type StaffUserPage,
  type StaffUserStatus,
  type StaffUserUpdate,
  UsersService,
} from "./users.service.ts";

const limitOf = (limit: number | string | undefined): number =>
  Math.min(Math.max(Number(limit ?? PROVISIONAL.pageSize), 1), PROVISIONAL.maxPageSize);
const list = <T>(v: T | T[] | undefined): T[] | undefined =>
  v === undefined ? undefined : ([v].flat() as T[]);

/** ADM5 (DR33, DR34, CC3). The guard has already checked the role, the key, the body and the ids against the contract. */
@Controller("v1")
export class UsersController {
  constructor(@Inject(UsersService) private readonly users: UsersService) {}

  @Get("users")
  @HttpCode(200)
  @Operation("listStaffUsers")
  listStaffUsers(
    @Query()
    query: {
      role?: StaffRole | StaffRole[];
      status?: StaffUserStatus | StaffUserStatus[];
      cursor?: string;
      limit?: string;
    },
    @Req() req: FastifyRequest,
  ): Promise<StaffUserPage> {
    return this.users.list(req.actor!, {
      role: list(query.role),
      status: list(query.status),
      cursor: query.cursor,
      limit: limitOf(query.limit),
    });
  }

  @Post("users")
  @HttpCode(201)
  @Operation("createStaffUser")
  createStaffUser(@Body() body: StaffUserCreate, @Req() req: FastifyRequest): Promise<StaffUser> {
    return this.users.create(req.actor!, body);
  }

  @Patch("users/:id")
  @HttpCode(200)
  @Operation("updateStaffUser")
  updateStaffUser(
    @Param("id") id: string,
    @Body() body: StaffUserUpdate,
    @Req() req: FastifyRequest,
  ): Promise<StaffUser> {
    return this.users.update(req.actor!, id.toLowerCase(), body);
  }

  @Post("users/:id/invitation")
  @HttpCode(200)
  @Operation("resendStaffInvitation")
  resendStaffInvitation(@Param("id") id: string, @Req() req: FastifyRequest): Promise<StaffUser> {
    return this.users.resend(req.actor!, id);
  }

  @Get("role-changes")
  @HttpCode(200)
  @Operation("listRoleChanges")
  listRoleChanges(
    @Query()
    query: { status?: RoleChangeStatus | RoleChangeStatus[]; cursor?: string; limit?: string },
    @Req() req: FastifyRequest,
  ): Promise<RoleChangePage> {
    return this.users.listChanges(req.actor!, {
      status: list(query.status),
      cursor: query.cursor,
      limit: limitOf(query.limit),
    });
  }

  @Post("role-changes/:id/approve")
  @HttpCode(200)
  @Operation("approveRoleChange")
  approveRoleChange(@Param("id") id: string, @Req() req: FastifyRequest): Promise<RoleChange> {
    return this.users.approve(req.actor!, id);
  }

  @Post("role-changes/:id/refuse")
  @HttpCode(200)
  @Operation("refuseRoleChange")
  refuseRoleChange(@Param("id") id: string, @Req() req: FastifyRequest): Promise<RoleChange> {
    return this.users.refuse(req.actor!, id);
  }

  @Post("staff/invitations/open")
  @HttpCode(200)
  @Operation("openStaffInvitation")
  openStaffInvitation(
    @Body() body: { token: string },
    @Req() req: FastifyRequest,
  ): Promise<InvitationSetup> {
    return this.users.open(body.token, req.ip);
  }

  @Post("staff/invitations/accept")
  @HttpCode(204)
  @Operation("acceptStaffInvitation")
  acceptStaffInvitation(
    @Body() body: { token: string; password: string; code: string },
    @Req() req: FastifyRequest,
  ): Promise<void> {
    return this.users.accept(body, req.ip);
  }
}
