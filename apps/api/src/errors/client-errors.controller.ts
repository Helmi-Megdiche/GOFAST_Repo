import { Body, Controller, HttpCode, Inject, Post, Req } from "@nestjs/common";
import { isBrowserErrorReport } from "@fastgo/domain";
import type { FastifyRequest } from "fastify";
import { isRedisLost } from "../auth/redis.ts";
import { ApiError } from "../http/errors.ts";
import { Operation } from "../http/operation.ts";
import { recordReport } from "./app-errors.ts";

export const CLIENT_ERROR_LIMIT = Symbol("fastgo:client-error-limit");
export type ClientErrorLimit = (ip: string) => Promise<{ allowed: boolean; retryAfterMs: number }>;

/**
 * #32 (WC11): an error a browser or an app caught. Public: nothing of the request but its body reaches the line, and the address
 * only counts the calls (hashed, `wiring.ts`).
 */
@Controller("v1")
export class ClientErrorsController {
  constructor(@Inject(CLIENT_ERROR_LIMIT) private readonly limit: ClientErrorLimit) {}

  @Post("client-errors")
  @HttpCode(204)
  @Operation("reportClientError")
  async reportClientError(@Body() body: unknown, @Req() req: FastifyRequest): Promise<void> {
    const { allowed, retryAfterMs } = await this.limit(req.ip).catch((error: unknown) => {
      // T59: a lost Redis is the filter's 503, with its Retry-After.
      if (isRedisLost(error)) throw error;
      throw new ApiError("PROVIDER_UNAVAILABLE");
    });
    if (!allowed) throw new ApiError("TOO_MANY_ATTEMPTS", [], Math.ceil(retryAfterMs / 1000));
    if (!isBrowserErrorReport(body))
      throw new ApiError("VALIDATION_FAILED", [{ name: "body", reason: "invalidBody" }]);
    recordReport(body);
  }
}
