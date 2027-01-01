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
import { Operation } from "../http/operation.ts";
import { requestEnded } from "../http/request-ended.ts";
import { contentDisposition } from "../files/content-disposition.ts";
import { ClaimAttachmentsService, type TicketAttachment } from "./attachments.service.ts";

/** GH-413: the files of a claim. The guard has checked the role, the path and the form against the contract. */
@Controller("v1")
export class ClaimAttachmentsController {
  constructor(
    @Inject(ClaimAttachmentsService) private readonly attachments: ClaimAttachmentsService,
  ) {}

  @Post("ticket-attachments")
  @HttpCode(201)
  @Operation("createTicketAttachment")
  create(
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<TicketAttachment> {
    return this.attachments.create(req.actor!, req.uploads ?? [], {
      ip: req.ip,
      ended: requestEnded(reply),
    });
  }

  @Get("tickets/:id/attachments/:attachment_id")
  @HttpCode(200)
  @Operation("getTicketAttachment")
  async read(
    @Param("id") id: string,
    @Param("attachment_id") attachmentId: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    const file = await this.attachments.read(req.actor!, id, attachmentId);
    // A personal document: saved, never shown in place and never kept by a shared cache.
    void reply.header("cache-control", "private, no-store");
    void reply.header("content-disposition", contentDisposition(file.name));
    return new StreamableFile(file.bytes, { type: file.type });
  }
}
