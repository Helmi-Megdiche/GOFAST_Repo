import { Body, Controller, Get, Inject, Param, Post, Req, Res } from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { OrderNotesService } from "./notes.service.ts";

type Schemas = components["schemas"];

/** ZB7: the staff's internal notes on an order. The guard has checked the role, the path and the body. */
@Controller("v1")
export class OrderNotesController {
  constructor(@Inject(OrderNotesService) private readonly notes: OrderNotesService) {}

  @Get("orders/:id/notes")
  @Operation("listOrderNotes")
  listOrderNotes(
    @Param("id") id: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Schemas["OrderNoteList"]> {
    // what the team says of a customer: never kept by a cache (also set on the 404)
    void reply.header("Cache-Control", "no-store");
    return this.notes.list(req.actor!, id);
  }

  @Post("orders/:id/notes")
  @Operation("createOrderNote")
  createOrderNote(
    @Param("id") id: string,
    @Body() body: Schemas["OrderNoteInput"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["OrderNoteAdded"]> {
    return this.notes.add(req.actor!, id, body.text);
  }
}
