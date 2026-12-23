import { Controller, Get, HttpCode, Inject, Query, Req, Res } from "@nestjs/common";
import type { Locale } from "@fastgo/i18n/locales";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../../http/operation.ts";
import { LabelsService } from "./labels.service.ts";

/** MER8 (PRO-06): the parcel labels. The guard has already checked the role, the ids and `lang` against the contract. */
@Controller("v1")
export class LabelsController {
  constructor(@Inject(LabelsService) private readonly service: LabelsService) {}

  @Get("parcel-labels")
  @HttpCode(200)
  @Operation("getParcelLabels")
  async getParcelLabels(
    @Query() query: { order_id: string | string[]; parcel_id?: string; lang?: Locale },
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Buffer> {
    const pdf = await this.service.labels(
      req.actor!,
      [query.order_id].flat(),
      query.lang ?? "fr",
      query.parcel_id,
    );
    void reply.header("Content-Type", "application/pdf");
    void reply.header("Content-Disposition", 'attachment; filename="labels.pdf"');
    void reply.header("Cache-Control", "no-store");
    return pdf;
  }
}
