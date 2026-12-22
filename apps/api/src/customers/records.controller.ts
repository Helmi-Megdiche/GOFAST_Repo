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
  RecordsService,
  type CustomerRecordCreateIn,
  type CustomerRecordOut,
  type CustomerRecordPageOut,
  type CustomerRecordUpdateIn,
  type CustomerRecordViewIn,
} from "./records.service.ts";

type ListParams = {
  view?: CustomerRecordViewIn;
  q?: string;
  cursor?: string;
  limit?: number | string;
};

/** BOR7 (BO-10, DR12, DR13). The guard has already checked the role, the query, the body and the id against the contract. */
@Controller("v1")
export class RecordsController {
  constructor(@Inject(RecordsService) private readonly records: RecordsService) {}

  @Get("customer-records")
  @HttpCode(200)
  @Operation("listCustomerRecords")
  listCustomerRecords(
    @Query() query: ListParams,
    @Req() req: FastifyRequest,
  ): Promise<CustomerRecordPageOut> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.records.list(req.actor!, {
      view: query.view,
      q: query.q,
      cursor: query.cursor,
      limit,
    });
  }

  @Post("customer-records")
  @HttpCode(201)
  @Operation("createCustomerRecord")
  createCustomerRecord(
    @Body() body: CustomerRecordCreateIn,
    @Req() req: FastifyRequest,
  ): Promise<CustomerRecordOut> {
    return this.records.create(req.actor!, body);
  }

  @Get("customer-records/:id")
  @HttpCode(200)
  @Operation("getCustomerRecord")
  getCustomerRecord(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<CustomerRecordOut> {
    return this.records.get(req.actor!, id);
  }

  @Patch("customer-records/:id")
  @HttpCode(200)
  @Operation("updateCustomerRecord")
  updateCustomerRecord(
    @Param("id") id: string,
    @Body() body: CustomerRecordUpdateIn,
    @Req() req: FastifyRequest,
  ): Promise<CustomerRecordOut> {
    return this.records.update(req.actor!, id, body);
  }
}
