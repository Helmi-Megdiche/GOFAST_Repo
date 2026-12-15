import { Controller, Get, Inject, Param, Post, Req, Res, StreamableFile } from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { MissionPhotosService } from "./photos.service.ts";

type Schemas = components["schemas"];

/** GH-230: the failure photo (R502). The guard has checked the roles, the path and the form against the contract. */
@Controller("v1")
export class PhotosController {
  constructor(@Inject(MissionPhotosService) private readonly photos: MissionPhotosService) {}

  @Post("missions/:id/photos")
  @Operation("createMissionPhoto")
  async createMissionPhoto(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Schemas["MissionPhotoCreated"] | Schemas["MissionPhotoNotStored"]> {
    const answer = await this.photos.create(req.actor!, id, req.uploads ?? []);
    void reply.status(answer.status);
    return answer.body;
  }

  @Get("photos/:id")
  @Operation("getPhoto")
  async getPhoto(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StreamableFile> {
    const photo = await this.photos.read(req.actor!, id);
    // A personal photo: never kept by a shared cache.
    void reply.header("cache-control", "private, no-store");
    return new StreamableFile(photo.bytes, { type: photo.type });
  }
}
