import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  ContractsService,
  type ContractCreateIn,
  type ContractListOut,
  type ContractOut,
  type ContractStatusOut,
} from "./contracts.service.ts";

type ListParams = {
  status?: ContractStatusOut | ContractStatusOut[];
  company_id?: string;
  cursor?: string;
  limit?: number | string;
};

/** The contract routes (PRO-01, R104). The guard has already checked the role, the key, the body and the id against the contract. */
@Controller("v1")
export class ContractsController {
  constructor(@Inject(ContractsService) private readonly contracts: ContractsService) {}

  @Get("contracts")
  @HttpCode(200)
  @Operation("listContracts")
  listContracts(@Query() query: ListParams, @Req() req: FastifyRequest): Promise<ContractListOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.contracts.list(req.actor!, {
      status: query.status === undefined ? undefined : [query.status].flat(),
      companyId: query.company_id,
      cursor: query.cursor,
      limit,
    });
  }

  @Post("contracts")
  @HttpCode(201)
  @Operation("createContract")
  createContract(@Body() body: ContractCreateIn, @Req() req: FastifyRequest): Promise<ContractOut> {
    return this.contracts.create(req.actor!, body);
  }

  @Post("contracts/:id/approve")
  @HttpCode(200)
  @Operation("approveContract")
  approveContract(@Param("id") id: string, @Req() req: FastifyRequest): Promise<ContractOut> {
    return this.contracts.approve(req.actor!, id);
  }
}
