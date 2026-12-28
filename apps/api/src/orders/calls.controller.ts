import { Controller, Inject, Param, Post, Req } from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { MaskedCallService } from "./calls.service.ts";

type Requested = components["schemas"]["CallRequested"];

/** SUI-08: the masked calls, the customer's side and the driver's. The guard has checked the role, the path and the Idempotency-Key. */
@Controller("v1")
export class MaskedCallsController {
  constructor(@Inject(MaskedCallService) private readonly calls: MaskedCallService) {}

  @Post("orders/:id/calls")
  @Operation("createOrderCall")
  createOrderCall(@Param("id") id: string, @Req() req: FastifyRequest): Promise<Requested> {
    return this.calls.callDriver(req.actor!, id, String(req.headers["idempotency-key"]));
  }

  @Post("missions/:id/calls")
  @Operation("createMissionCall")
  createMissionCall(@Param("id") id: string, @Req() req: FastifyRequest): Promise<Requested> {
    return this.calls.callStop(req.actor!, id, String(req.headers["idempotency-key"]));
  }
}
