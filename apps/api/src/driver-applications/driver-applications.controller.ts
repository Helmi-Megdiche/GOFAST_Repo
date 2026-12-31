import type { components } from "@fastgo/contract";
import type { DriverApplicationKind } from "@fastgo/domain";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
} from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { contentDisposition } from "../files/content-disposition.ts";
import { Operation } from "../http/operation.ts";
import { requestEnded } from "../http/request-ended.ts";
import { DriverApplicationsService } from "./driver-applications.service.ts";

type Schemas = components["schemas"];

/** BO-11, FE-05 (#62). The guard has checked the role, the path and the body against the contract. */
@Controller("v1")
export class DriverApplicationsController {
  constructor(
    @Inject(DriverApplicationsService) private readonly applications: DriverApplicationsService,
  ) {}

  @Post("driver-application-uploads")
  @HttpCode(201)
  @Operation("startDriverApplication")
  start(
    @Body() body: Schemas["DriverApplicationStart"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverApplicationUpload"]> {
    return this.applications.start(body.altcha, { ip: req.ip });
  }

  @Post("driver-application-uploads/documents")
  @HttpCode(201)
  @Operation("addDriverApplicationDocument")
  addDocument(
    @Body() body: { upload_token: string; kind: DriverApplicationKind },
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Schemas["DriverApplicationDocumentStored"]> {
    return this.applications.addDocument(body, req.uploads ?? [], {
      ip: req.ip,
      ended: requestEnded(reply),
    });
  }

  @Post("driver-applications")
  @HttpCode(201)
  @Operation("createDriverApplication")
  submit(
    @Body() body: Schemas["DriverApplicationRequest"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverApplicationCreated"]> {
    return this.applications.submit(body, { ip: req.ip });
  }

  @Get("driver-applications")
  @HttpCode(200)
  @Operation("listDriverApplications")
  list(
    @Query() query: { status?: string; cursor?: string; limit?: string },
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverApplicationList"]> {
    return this.applications.list(req.actor!, {
      status: query.status,
      cursor: query.cursor,
      limit: query.limit === undefined ? 20 : Number(query.limit),
    });
  }

  @Get("driver-applications/:id")
  @HttpCode(200)
  @Operation("getDriverApplication")
  get(@Param("id") id: string, @Req() req: FastifyRequest): Promise<Schemas["DriverApplication"]> {
    return this.applications.get(req.actor!, id);
  }

  @Get("driver-applications/:id/documents/:kind")
  @HttpCode(200)
  @Operation("getDriverApplicationDocument")
  async document(
    @Param("id") id: string,
    @Param("kind") kind: DriverApplicationKind,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    const file = await this.applications.document(req.actor!, id, kind);
    // A personal document: saved, never shown in place and never kept by a shared cache.
    void reply.header("cache-control", "private, no-store");
    void reply.header("content-disposition", contentDisposition(file.name));
    return new StreamableFile(file.bytes, { type: file.type });
  }

  @Post("driver-applications/:id/accept")
  @HttpCode(200)
  @Operation("acceptDriverApplication")
  accept(
    @Param("id") id: string,
    @Body() body: Schemas["DriverApplicationAccept"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverApplication"]> {
    return this.applications.accept(req.actor!, id, body);
  }

  @Post("driver-applications/:id/refuse")
  @HttpCode(200)
  @Operation("refuseDriverApplication")
  refuse(
    @Param("id") id: string,
    @Body() body: Schemas["DriverApplicationRefuse"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DriverApplication"]> {
    return this.applications.refuse(req.actor!, id, body);
  }
}
