import {
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  Res,
  StreamableFile,
} from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { contentDisposition } from "../files/content-disposition.ts";
import { Operation } from "../http/operation.ts";
import type { PaymentOut } from "./payments.service.ts";
import { PaymentProofsService } from "./proofs.service.ts";

/** INV5 (FIN-05, DR26): the proof of a payment. The guard has checked the role, the path and the form against the contract. */
@Controller("v1")
export class PaymentProofsController {
  constructor(@Inject(PaymentProofsService) private readonly proofs: PaymentProofsService) {}

  @Post("payments/:id/proof")
  @HttpCode(201)
  @Operation("uploadPaymentProof")
  uploadPaymentProof(@Param("id") id: string, @Req() req: FastifyRequest): Promise<PaymentOut> {
    return this.proofs.create(req.actor!, id, req.uploads ?? []);
  }

  @Get("payments/:id/proof")
  @HttpCode(200)
  @Operation("getPaymentProof")
  async getPaymentProof(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    const proof = await this.proofs.read(req.actor!, id);
    // A personal document: never kept by a shared cache.
    void reply.header("cache-control", "private, no-store");
    // Saved, not opened, as every stored file. The name it was sent with is not kept.
    const name = `payment-${id}.${proof.type.split("/")[1]}`;
    void reply.header("content-disposition", contentDisposition(name));
    return new StreamableFile(proof.bytes, { type: proof.type });
  }
}
