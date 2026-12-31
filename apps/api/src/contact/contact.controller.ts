import { Body, Controller, Get, Header, HttpCode, Inject, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { requestEnded } from "../http/request-ended.ts";
import type { CaptchaChallenge } from "./captcha.ts";
import {
  type ContactRequestCreated,
  type ContactRequestInput,
  ContactService,
} from "./contact.service.ts";

/** GH-27 (FE-06): the public contact form and its captcha. The guard has checked the form against the contract. */
@Controller("v1")
export class ContactController {
  constructor(@Inject(ContactService) private readonly contact: ContactService) {}

  @Get("captcha-challenges")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @Operation("getCaptchaChallenge")
  challenge(@Req() req: FastifyRequest): Promise<CaptchaChallenge> {
    return this.contact.challenge({ ip: req.ip });
  }

  @Post("contact-requests")
  @HttpCode(201)
  @Operation("createContactRequest")
  create(
    @Body() body: ContactRequestInput,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ContactRequestCreated> {
    return this.contact.create(body, req.uploads ?? [], {
      ip: req.ip,
      ended: requestEnded(reply),
    });
  }
}
