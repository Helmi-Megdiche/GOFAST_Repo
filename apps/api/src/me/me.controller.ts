import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
} from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyRequest } from "fastify";
import { ctxOf } from "../auth/auth.controller.ts";
import { AuthService } from "../auth/auth.service.ts";
import { Operation } from "../http/operation.ts";
import {
  type SavedAddress,
  type SavedAddressIn,
  type SavedRecipient,
  type SavedRecipientIn,
  MeService,
} from "./me.service.ts";

/** GH-122: the address book and the saved recipients. The guard has already checked the role, the id and the body against the contract. */
@Controller("v1/me")
export class MeController {
  constructor(
    @Inject(MeService) private readonly me: MeService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  /** R605 ESP-03: what the signed-in private customer owes, and the return fees in it. */
  @Get("balance")
  @HttpCode(200)
  @Operation("getMyBalance")
  getMyBalance(
    @Req() req: FastifyRequest,
  ): Promise<{ return_balance_millimes: number; amount_due_millimes: number }> {
    return this.me.balance(req.actor!);
  }

  /** R105: closes the account of the signed-in person (the contract: individuals and merchants), with its password or an SMS code (SEC4). */
  @Delete()
  @HttpCode(204)
  @Operation("closeMe")
  async closeMe(
    @Body() body: components["schemas"]["AccountClosing"],
    @Req() req: FastifyRequest,
  ): Promise<void> {
    const prove = await this.auth.closingProof(req.actor!, body, ctxOf(req));
    return this.me.closeMe(req.actor!, prove);
  }

  @Get("addresses")
  @HttpCode(200)
  @Operation("listAddresses")
  listAddresses(@Req() req: FastifyRequest): Promise<SavedAddress[]> {
    return this.me.listAddresses(req.actor!);
  }

  @Post("addresses")
  @HttpCode(201)
  @Operation("createAddress")
  createAddress(@Body() body: SavedAddressIn, @Req() req: FastifyRequest): Promise<SavedAddress> {
    return this.me.createAddress(req.actor!, body);
  }

  @Patch("addresses/:id")
  @HttpCode(200)
  @Operation("updateAddress")
  updateAddress(
    @Param("id") id: string,
    @Body() body: SavedAddressIn,
    @Req() req: FastifyRequest,
  ): Promise<SavedAddress> {
    return this.me.updateAddress(req.actor!, id, body);
  }

  @Delete("addresses/:id")
  @HttpCode(204)
  @Operation("deleteAddress")
  deleteAddress(@Param("id") id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.me.deleteAddress(req.actor!, id);
  }

  @Get("recipients")
  @HttpCode(200)
  @Operation("listRecipients")
  listRecipients(@Req() req: FastifyRequest): Promise<SavedRecipient[]> {
    return this.me.listRecipients(req.actor!);
  }

  @Post("recipients")
  @HttpCode(201)
  @Operation("createRecipient")
  createRecipient(
    @Body() body: SavedRecipientIn,
    @Req() req: FastifyRequest,
  ): Promise<SavedRecipient> {
    return this.me.createRecipient(req.actor!, body);
  }

  @Patch("recipients/:id")
  @HttpCode(200)
  @Operation("updateRecipient")
  updateRecipient(
    @Param("id") id: string,
    @Body() body: SavedRecipientIn,
    @Req() req: FastifyRequest,
  ): Promise<SavedRecipient> {
    return this.me.updateRecipient(req.actor!, id, body);
  }

  @Delete("recipients/:id")
  @HttpCode(204)
  @Operation("deleteRecipient")
  deleteRecipient(@Param("id") id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.me.deleteRecipient(req.actor!, id);
  }
}
