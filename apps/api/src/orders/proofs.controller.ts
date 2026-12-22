import { Controller, Get, Inject, Param, Req, Res, StreamableFile } from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { OrderProofsService } from "./proofs.service.ts";

/** SUI-05: the proofs of delivery for the sender. The guard has checked the role and the path against the contract. */
@Controller("v1")
export class OrderProofsController {
  constructor(@Inject(OrderProofsService) private readonly proofs: OrderProofsService) {}

  @Get("orders/:id/proofs")
  @Operation("getOrderProofs")
  getOrderProofs(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
  ): Promise<components["schemas"]["OrderProofs"]> {
    return this.proofs.list(req.actor!, id);
  }

  @Get("proofs/:id/image")
  @Operation("getProofImage")
  async getProofImage(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    const image = await this.proofs.image(req.actor!, id);
    // A personal image: never kept by a shared cache.
    void reply.header("cache-control", "private, no-store");
    return new StreamableFile(image.bytes, { type: image.type });
  }
}
