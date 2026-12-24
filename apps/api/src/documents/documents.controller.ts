import type { components } from "@fastgo/contract";
import {
  Body,
  Controller,
  Delete,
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
import type { Lang } from "../invoices/documents.service.ts";
import { PROVISIONAL } from "../provisional.ts";
import { type Document, DocumentsService } from "./documents.service.ts";

type Schemas = components["schemas"];

type ListParams = {
  kind?: string | string[];
  q?: string;
  match_kind?: string | string[];
  link_type?: string;
  link_id?: string;
  cursor?: string;
  limit?: string;
};

const many = (v: string | string[] | undefined): string[] | undefined =>
  v === undefined ? undefined : [v].flat();

/** GES-02 (DR31): the documents library. The guard has checked the role, the key, the query and the form against the contract. */
@Controller("v1")
export class DocumentsController {
  constructor(@Inject(DocumentsService) private readonly documents: DocumentsService) {}

  @Get("documents")
  @HttpCode(200)
  @Operation("listDocuments")
  list(@Query() query: ListParams, @Req() req: FastifyRequest): Promise<Schemas["DocumentPage"]> {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.documents.list(req.actor!, {
      kinds: many(query.kind),
      q: query.q,
      matchKinds: many(query.match_kind),
      linkType: query.link_type,
      linkId: query.link_id,
      cursor: query.cursor,
      limit,
    });
  }

  @Get("documents/:source/:id/file")
  @HttpCode(200)
  @Operation("getDocumentFile")
  async file(
    @Param("source") source: string,
    @Param("id") id: string,
    @Query() query: { lang?: Lang },
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    const file = await this.documents.open(req.actor!, source, id, query.lang ?? "fr");
    // A personal document: saved, never shown in place and never kept by a shared cache.
    void reply.header("cache-control", "private, no-store");
    void reply.header("content-disposition", contentDisposition(file.name));
    return new StreamableFile(file.bytes, { type: file.type });
  }

  @Post("documents")
  @HttpCode(201)
  @Operation("createDocument")
  create(@Body() body: Schemas["DocumentInput"], @Req() req: FastifyRequest): Promise<Document> {
    return this.documents.create(req.actor!, body, req.uploads ?? []);
  }

  @Delete("documents/:id")
  @HttpCode(204)
  @Operation("removeDocument")
  remove(@Param("id") id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.documents.remove(req.actor!, id);
  }

  @Get("document-links")
  @HttpCode(200)
  @Operation("listDocumentLinks")
  links(
    @Query() query: { kind: string; q: string },
    @Req() req: FastifyRequest,
  ): Promise<Schemas["DocumentLinkOptionList"]> {
    return this.documents.links(req.actor!, query.kind, query.q);
  }
}
