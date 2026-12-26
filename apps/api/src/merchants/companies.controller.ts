import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  CompaniesService,
  type CompanyListOut,
  type CompanyOut,
  type CompanyStatusOut,
} from "./companies.service.ts";
import type { CompanyIdentityIn } from "./company-identity.ts";

type ListParams = {
  q?: string;
  status?: CompanyStatusOut;
  cursor?: string;
  limit?: number | string;
};

/** The company reads (BO-10, DR12, PRO-01) and the merchant's own change (WA2). The guard has already checked the role, the query and the id against the contract. */
@Controller("v1")
export class CompaniesController {
  constructor(@Inject(CompaniesService) private readonly companies: CompaniesService) {}

  @Get("companies")
  @HttpCode(200)
  @Operation("listCompanies")
  listCompanies(@Query() query: ListParams, @Req() req: FastifyRequest): Promise<CompanyListOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.companies.list(req.actor!, {
      q: query.q,
      status: query.status,
      cursor: query.cursor,
      limit,
    });
  }

  @Get("me/company")
  @HttpCode(200)
  @Operation("getMyCompany")
  getMyCompany(@Req() req: FastifyRequest): Promise<CompanyOut> {
    return this.companies.mine(req.actor!);
  }

  @Patch("me/company")
  @HttpCode(200)
  @Operation("updateMyCompany")
  updateMyCompany(
    @Body() body: CompanyIdentityIn,
    @Req() req: FastifyRequest,
  ): Promise<CompanyOut> {
    return this.companies.changeMine(req.actor!, body);
  }

  @Get("companies/:id")
  @HttpCode(200)
  @Operation("getCompany")
  getCompany(@Param("id") id: string, @Req() req: FastifyRequest): Promise<CompanyOut> {
    return this.companies.get(req.actor!, id);
  }
}
