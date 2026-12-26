import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  SettingsService,
  type SettingChangeCreateIn,
  type SettingChangeOut,
  type SettingChangePageOut,
  type SettingChangeStatusOut,
  type SettingListOut,
} from "./settings.service.ts";

type ListParams = {
  status?: SettingChangeStatusOut | SettingChangeStatusOut[];
  setting?: SettingChangeCreateIn["setting"];
  contract_id?: string;
  cursor?: string;
  limit?: number | string;
};

/** The setting routes (DR34). The guard has already checked the role, the key, the body and the id against the contract. */
@Controller("v1")
export class SettingsController {
  constructor(@Inject(SettingsService) private readonly settings: SettingsService) {}

  @Get("settings")
  @HttpCode(200)
  @Operation("listSettings")
  listSettings(@Req() req: FastifyRequest): Promise<SettingListOut> {
    return this.settings.settings(req.actor!);
  }

  @Get("setting-changes")
  @HttpCode(200)
  @Operation("listSettingChanges")
  listSettingChanges(
    @Query() query: ListParams,
    @Req() req: FastifyRequest,
  ): Promise<SettingChangePageOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.settings.changes(req.actor!, {
      status: query.status === undefined ? undefined : [query.status].flat(),
      setting: query.setting,
      contractId: query.contract_id,
      cursor: query.cursor,
      limit,
    });
  }

  @Post("setting-changes")
  @HttpCode(201)
  @Operation("createSettingChange")
  createSettingChange(
    @Body() body: SettingChangeCreateIn,
    @Req() req: FastifyRequest,
  ): Promise<SettingChangeOut> {
    return this.settings.request(req.actor!, body);
  }

  @Post("setting-changes/:id/approve")
  @HttpCode(200)
  @Operation("approveSettingChange")
  approveSettingChange(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<SettingChangeOut> {
    return this.settings.approve(req.actor!, id);
  }

  @Post("setting-changes/:id/refuse")
  @HttpCode(200)
  @Operation("refuseSettingChange")
  refuseSettingChange(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<SettingChangeOut> {
    return this.settings.refuse(req.actor!, id);
  }

  @Post("setting-changes/:id/withdraw")
  @HttpCode(200)
  @Operation("withdrawSettingChange")
  withdrawSettingChange(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<SettingChangeOut> {
    return this.settings.withdraw(req.actor!, id);
  }
}
