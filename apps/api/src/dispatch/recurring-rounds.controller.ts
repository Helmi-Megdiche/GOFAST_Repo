import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
} from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import {
  RecurringRoundsService,
  type RecurringRoundUpdate,
  type RecurringRoundWrite,
} from "./recurring-rounds.ts";

/** GES-09 (A07). The guard has already checked the role, the parameters and the body against the contract. */
@Controller("v1/recurring-rounds")
export class RecurringRoundsController {
  constructor(@Inject(RecurringRoundsService) private readonly rounds: RecurringRoundsService) {}

  @Get()
  @Operation("listRecurringRounds")
  listRecurringRounds(@Req() req: FastifyRequest) {
    return this.rounds.list(req.actor!);
  }

  @Post()
  @Operation("createRecurringRound")
  createRecurringRound(@Body() body: RecurringRoundWrite, @Req() req: FastifyRequest) {
    return this.rounds.create(req.actor!, body);
  }

  @Get("due")
  @Operation("listDueRecurringRounds")
  listDueRecurringRounds(@Req() req: FastifyRequest, @Query() query: { day?: string }) {
    return this.rounds.due(req.actor!, query.day);
  }

  @Get("merchants")
  @Operation("listRecurringRoundMerchants")
  listRecurringRoundMerchants(@Req() req: FastifyRequest) {
    return this.rounds.merchants(req.actor!);
  }

  @Put(":id")
  @Operation("updateRecurringRound")
  updateRecurringRound(
    @Param("id") id: string,
    @Body() body: RecurringRoundUpdate,
    @Req() req: FastifyRequest,
  ) {
    return this.rounds.update(req.actor!, id, body);
  }

  @Delete(":id")
  @HttpCode(204)
  @Operation("stopRecurringRound")
  stopRecurringRound(@Param("id") id: string, @Req() req: FastifyRequest) {
    return this.rounds.stop(req.actor!, id);
  }
}
