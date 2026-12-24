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
  RoundsService,
  type RoundAssignment,
  type RoundUpdate,
  type RoundWrite,
} from "./rounds.ts";

/** BO-15 (A07). The guard has already checked the role, the parameters and the body against the contract. */
@Controller("v1/rounds")
export class RoundsController {
  constructor(@Inject(RoundsService) private readonly rounds: RoundsService) {}

  @Get()
  @Operation("listRounds")
  listRounds(@Req() req: FastifyRequest, @Query() query: { day?: string }) {
    return this.rounds.list(req.actor!, query.day);
  }

  @Post()
  @Operation("createRound")
  createRound(@Body() body: RoundWrite, @Req() req: FastifyRequest) {
    return this.rounds.create(req.actor!, body);
  }

  @Get(":id")
  @Operation("getRound")
  getRound(@Param("id") id: string, @Req() req: FastifyRequest) {
    return this.rounds.get(req.actor!, id);
  }

  @Put(":id")
  @Operation("updateRound")
  updateRound(@Param("id") id: string, @Body() body: RoundUpdate, @Req() req: FastifyRequest) {
    return this.rounds.update(req.actor!, id, body);
  }

  @Delete(":id")
  @HttpCode(204)
  @Operation("cancelRound")
  cancelRound(@Param("id") id: string, @Req() req: FastifyRequest) {
    return this.rounds.cancel(req.actor!, id);
  }

  @Get(":id/drivers")
  @Operation("listRoundDrivers")
  listRoundDrivers(@Param("id") id: string, @Req() req: FastifyRequest) {
    return this.rounds.drivers(req.actor!, id);
  }

  @Post(":id/driver")
  @HttpCode(200)
  @Operation("assignRound")
  assignRound(@Param("id") id: string, @Body() body: RoundAssignment, @Req() req: FastifyRequest) {
    return this.rounds.assign(req.actor!, id, body);
  }
}
