import { Body, Controller, HttpCode, Inject, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { SimulationService, type SimulationIn, type SimulationOut } from "./simulation.service.ts";

/** XB5 (BO-14). The guard has already checked the role and the body against the contract. */
@Controller("v1")
export class SimulationController {
  constructor(@Inject(SimulationService) private readonly simulation: SimulationService) {}

  @Post("price-simulations")
  @HttpCode(200)
  @Operation("createPriceSimulation")
  createPriceSimulation(
    @Body() body: SimulationIn,
    @Req() req: FastifyRequest,
  ): Promise<SimulationOut> {
    return this.simulation.simulate(req.actor!, body);
  }
}
