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
  Query,
  Req,
} from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import { StaffFilesService } from "./staff-files.service.ts";

type Schemas = components["schemas"];
type Signed = NonNullable<FastifyRequest["actor"]>;
type Paging = { cursor?: string; limit?: number | string };

const limitOf = (limit: number | string | undefined): number =>
  Math.min(Math.max(Number(limit ?? PROVISIONAL.pageSize), 1), PROVISIONAL.maxPageSize);

/** GES-06 (DR36, screen A26): HR files, leave and clocking. The guard has checked the role, the query and the body against the contract. */
@Controller("v1")
export class StaffFilesController {
  constructor(@Inject(StaffFilesService) private readonly staff: StaffFilesService) {}

  @Get("staff-files")
  @HttpCode(200)
  @Operation("listStaffFiles")
  listStaffFiles(
    @Req() req: FastifyRequest,
    @Query() query: Paging & { q?: string; present?: boolean | string },
  ): Promise<Schemas["StaffFileList"]> {
    return this.staff.list(req.actor as Signed, {
      q: query.q,
      present: query.present === undefined ? undefined : String(query.present) === "true",
      cursor: query.cursor,
      limit: limitOf(query.limit),
    });
  }

  @Post("staff-files")
  @HttpCode(201)
  @Operation("createStaffFile")
  createStaffFile(
    @Body() body: Schemas["StaffFileCreate"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["StaffFile"]> {
    return this.staff.create(req.actor as Signed, body);
  }

  @Get("staff-files/:id")
  @HttpCode(200)
  @Operation("getStaffFile")
  getStaffFile(@Param("id") id: string, @Req() req: FastifyRequest): Promise<Schemas["StaffFile"]> {
    return this.staff.get(req.actor as Signed, id);
  }

  @Patch("staff-files/:id")
  @HttpCode(200)
  @Operation("updateStaffFile")
  updateStaffFile(
    @Param("id") id: string,
    @Body() body: Schemas["StaffFileChange"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["StaffFile"]> {
    return this.staff.update(req.actor as Signed, id, body);
  }

  @Get("staff-file-accounts")
  @HttpCode(200)
  @Operation("listStaffFileAccounts")
  listStaffFileAccounts(
    @Query() query: { q: string },
    @Req() req: FastifyRequest,
  ): Promise<Schemas["StaffFileAccountList"]> {
    return this.staff.accounts(req.actor as Signed, query.q);
  }

  @Get("staff-leaves")
  @HttpCode(200)
  @Operation("listStaffLeaves")
  listStaffLeaves(
    @Req() req: FastifyRequest,
    @Query() query: Paging & { staff_file_id?: string; status?: string | string[] },
  ): Promise<Schemas["StaffLeaveList"]> {
    return this.staff.leaves(req.actor as Signed, {
      staffFileId: query.staff_file_id,
      statuses: query.status === undefined ? undefined : [query.status].flat(),
      cursor: query.cursor,
      limit: limitOf(query.limit),
    });
  }

  @Post("staff-leaves")
  @HttpCode(201)
  @Operation("createStaffLeave")
  createStaffLeave(
    @Body() body: Schemas["StaffLeaveCreate"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["StaffLeave"]> {
    return this.staff.addLeave(req.actor as Signed, body);
  }

  @Patch("staff-leaves/:id")
  @HttpCode(200)
  @Operation("updateStaffLeave")
  updateStaffLeave(
    @Param("id") id: string,
    @Body() body: Schemas["StaffLeaveChange"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["StaffLeave"]> {
    return this.staff.decideLeave(req.actor as Signed, id, body);
  }

  @Get("staff-shifts")
  @HttpCode(200)
  @Operation("listStaffShifts")
  listStaffShifts(
    @Req() req: FastifyRequest,
    @Query()
    query: Paging & {
      from: string;
      to: string;
      staff_file_id?: string;
      open?: boolean | string;
    },
  ): Promise<Schemas["StaffShiftList"]> {
    return this.staff.shifts(req.actor as Signed, {
      from: query.from,
      to: query.to,
      staffFileId: query.staff_file_id,
      open: query.open === undefined ? undefined : String(query.open) === "true",
      cursor: query.cursor,
      limit: limitOf(query.limit),
    });
  }

  @Post("staff-shifts")
  @HttpCode(201)
  @Operation("createStaffShift")
  createStaffShift(
    @Body() body: Schemas["StaffShiftCreate"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["StaffShift"]> {
    return this.staff.addShift(req.actor as Signed, body);
  }

  @Patch("staff-shifts/:id")
  @HttpCode(200)
  @Operation("updateStaffShift")
  updateStaffShift(
    @Param("id") id: string,
    @Body() body: Schemas["StaffShiftChange"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["StaffShift"]> {
    return this.staff.endShift(req.actor as Signed, id, body);
  }

  @Delete("staff-shifts/:id")
  @HttpCode(204)
  @Operation("removeStaffShift")
  removeStaffShift(@Param("id") id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.staff.removeShift(req.actor as Signed, id);
  }

  @Get("staff-hours")
  @HttpCode(200)
  @Operation("getStaffHours")
  getStaffHours(
    @Query() query: { from: string; to: string },
    @Req() req: FastifyRequest,
  ): Promise<Schemas["StaffHours"]> {
    return this.staff.hours(req.actor as Signed, query.from, query.to);
  }
}
