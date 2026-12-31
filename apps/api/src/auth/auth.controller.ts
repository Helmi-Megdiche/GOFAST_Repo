import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Patch,
  Post,
  Put,
  Req,
  Res,
} from "@nestjs/common";
import type { components } from "@fastgo/contract";
import type { FastifyReply, FastifyRequest } from "fastify";
import { pickLocale } from "../http/messages.ts";
import { Operation } from "../http/operation.ts";
import { AuthService, type Ctx, type SignedIn } from "./auth.service.ts";
import { doorOf } from "../http/door.ts";
import { type CsrfOptions, CSRF_OPTIONS } from "./csrf.ts";
import { sessionCookieOptions } from "./sessions.ts";

type Schemas = components["schemas"];

const localeOf = (req: FastifyRequest): string => {
  const first = String(req.headers["accept-language"] ?? "")
    .split(",")[0]
    ?.trim()
    .slice(0, 2)
    .toLowerCase();
  return first === "ar" || first === "en" ? first : "fr";
};

export const ctxOf = (req: FastifyRequest): Ctx => ({
  ip: req.ip,
  requestId: String(req.id),
  locale: localeOf(req),
  door: doorOf(req.headers) ?? undefined,
});

@Controller("v1")
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(CSRF_OPTIONS) private readonly cookie: CsrfOptions,
  ) {}

  private setSession(reply: FastifyReply, s: SignedIn): void {
    void reply.setCookie(this.cookie.cookieName, s.sessionId, sessionCookieOptions(s.staff));
  }

  @Post("sessions")
  @HttpCode(201)
  @Operation("createSession")
  async createSession(
    @Body() body: Schemas["SignInRequest"],
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Schemas["Me"]> {
    const previousSession = (req.cookies ?? {})[this.cookie.cookieName];
    const s = await this.auth.signIn(body, { ...ctxOf(req), previousSession });
    this.setSession(reply, s);
    return s.me;
  }

  @Post("staff/sessions")
  @HttpCode(201)
  @Operation("createStaffSession")
  async createStaffSession(
    @Body() body: Schemas["StaffSignInRequest"],
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Schemas["Me"]> {
    const previousSession = (req.cookies ?? {})[this.cookie.cookieName];
    const s = await this.auth.staffSignIn(body, { ...ctxOf(req), previousSession });
    this.setSession(reply, s);
    return s.me;
  }

  @Delete("sessions")
  @HttpCode(204)
  @Operation("deleteSession")
  async deleteSession(
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    // GH-205: on this route a driver may sign out with `Authorization: Bearer` (the guard keeps the id it resolved): that session
    // ends, and a cookie the request may also carry is left alone (it is another session).
    if (req.bearerSession) {
      await this.auth.signOut(req.bearerSession);
      return;
    }
    const id = (req.cookies ?? {})[this.cookie.cookieName];
    if (id) await this.auth.signOut(id);
    void reply.clearCookie(this.cookie.cookieName, {
      ...sessionCookieOptions(false),
      maxAge: undefined,
    });
  }

  @Post("phone-checks")
  @HttpCode(202)
  @Operation("createPhoneCheck")
  createPhoneCheck(@Body() body: Schemas["PhoneCheckRequest"], @Req() req: FastifyRequest) {
    return this.auth.sendCode(body, ctxOf(req));
  }

  @Post("phone-checks/verify")
  @HttpCode(200)
  @Operation("verifyPhoneCheck")
  verifyPhoneCheck(@Body() body: Schemas["PhoneCheckVerifyRequest"], @Req() req: FastifyRequest) {
    return this.auth.verifyCode(body, ctxOf(req));
  }

  @Post("accounts")
  @HttpCode(201)
  @Operation("createAccount")
  async createAccount(
    @Body() body: Schemas["SignUpRequest"],
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Schemas["Me"]> {
    const s = await this.auth.signUp(body, ctxOf(req));
    this.setSession(reply, s);
    return s.me;
  }

  @Post("team-invitations/open")
  @HttpCode(200)
  @Operation("openTeamInvitations")
  openTeamInvitations(
    @Body() body: Schemas["TeamInvitationsOpen"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["TeamInvitation"][]> {
    return this.auth.openTeamInvitations(body, ctxOf(req));
  }

  @Post("team-invitations/accept")
  @HttpCode(201)
  @Operation("acceptTeamInvitation")
  async acceptTeamInvitation(
    @Body() body: Schemas["TeamInvitationAccept"],
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Schemas["Me"]> {
    const s = await this.auth.acceptTeamInvitation(body, ctxOf(req));
    this.setSession(reply, s);
    return s.me;
  }

  @Post("app/sessions")
  @HttpCode(201)
  @Operation("createAppSession")
  createAppSession(
    @Body() body: Schemas["AppSignInRequest"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["AppSignedIn"]> {
    return this.auth.appSignIn(body, ctxOf(req));
  }

  @Post("sessions/google")
  @HttpCode(201)
  @Operation("createGoogleSession")
  async createGoogleSession(
    @Body() body: Schemas["GoogleSignInRequest"],
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Schemas["Me"]> {
    // GH-212: the language of a new account is the body's `locale`, else the first of fr, ar, en in Accept-Language, else fr.
    const ctx = {
      ...ctxOf(req),
      locale: pickLocale(req.headers["accept-language"]),
      previousSession: (req.cookies ?? {})[this.cookie.cookieName],
    };
    const s = await this.auth.googleSignIn(body, ctx);
    this.setSession(reply, s);
    return s.me;
  }

  @Post("password-resets")
  @HttpCode(204)
  @Operation("createPasswordReset")
  async createPasswordReset(
    @Body() body: Schemas["PasswordResetRequest"],
    @Req() req: FastifyRequest,
  ): Promise<void> {
    await this.auth.resetPassword(body, ctxOf(req));
  }

  @Get("me")
  @HttpCode(200)
  @Operation("getMe")
  getMe(@Req() req: FastifyRequest): Promise<Schemas["Me"]> {
    return this.auth.me(req.actor as NonNullable<FastifyRequest["actor"]>);
  }

  @Patch("me")
  @HttpCode(200)
  @Operation("updateMe")
  updateMe(@Body() body: Schemas["MeChange"], @Req() req: FastifyRequest): Promise<Schemas["Me"]> {
    return this.auth.updateMe(req.actor as NonNullable<FastifyRequest["actor"]>, body);
  }

  @Post("me/closing-codes")
  @HttpCode(202)
  @Operation("createMyClosingCode")
  createMyClosingCode(@Req() req: FastifyRequest): Promise<Schemas["ClosingCodeSent"]> {
    return this.auth.sendClosingCode(req.actor as NonNullable<FastifyRequest["actor"]>, ctxOf(req));
  }

  @Post("me/email-checks")
  @HttpCode(202)
  @Operation("createMyEmailCheck")
  createMyEmailCheck(@Body() body: Schemas["EmailCheckRequest"], @Req() req: FastifyRequest) {
    return this.auth.sendEmailCode(
      req.actor as NonNullable<FastifyRequest["actor"]>,
      body,
      ctxOf(req),
    );
  }

  @Put("me/email")
  @HttpCode(200)
  @Operation("setMyEmail")
  setMyEmail(
    @Body() body: Schemas["EmailChange"],
    @Req() req: FastifyRequest,
  ): Promise<Schemas["Me"]> {
    return this.auth.setEmail(req.actor as NonNullable<FastifyRequest["actor"]>, body, ctxOf(req));
  }
}
