import { randomUUID } from "node:crypto";
import fastifyCookie from "@fastify/cookie";
import type { FastifyReply, FastifyRequest } from "fastify";
import fastifyHelmet from "@fastify/helmet";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { AppModule, type AppOptions } from "./app.module.ts";
import { MAX_ATTACHMENT_BYTES } from "@fastgo/domain";
import { errorMessage } from "./http/messages.ts";
import { requestLogHook } from "./http/request-log.ts";
import { registerMultipart } from "./http/multipart.ts";
import { OPERATIONS, type Operation } from "./http/tokens.ts";

/** The HTTP app of the `api` process. Tests build it with their own module options. */
export async function createApp(
  config: { trustProxy: number | false },
  options: AppOptions = {},
): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.register(options),
    new FastifyAdapter({
      // A hop count, never `true`: with `true` the left-most X-Forwarded-For entry (the client's own
      // header) becomes req.ip and every IP limit can be dodged by changing it.
      // proxy-addr counts the socket address as hop 0: trust the first `n` addresses.
      trustProxy: config.trustProxy
        ? (_address: string, hop: number) => hop < Number(config.trustProxy)
        : false,
      genReqId: () => randomUUID(),
      bodyLimit: 1_048_576,
      // The router refuses a path parameter over 100 characters (414) or a malformed URL before any guard
      // runs. A path id is a UUID: both are a plain 400 with the contract's error body (Schemathesis, GH-10).
      frameworkErrors: (error: { code?: string }, req: FastifyRequest, reply: FastifyReply) => {
        void reply.status(400).send({
          error: {
            code: "VALIDATION_FAILED",
            message: errorMessage("VALIDATION_FAILED", req.headers["accept-language"]),
            fields: [
              {
                name: "path",
                reason: error.code === "FST_ERR_MAX_PARAM_LENGTH" ? "tooLong" : "invalid",
              },
            ],
            trace_id: String(req.id),
          },
        });
      },
    }),
    { logger: process.env.NODE_ENV === "test" ? false : undefined },
  );
  // GH-27: multipart bodies, only on the operations whose contract body is multipart; one file of at most MAX_ATTACHMENT_BYTES
  // (5 MB, FE-06), enforced while reading. A text field: 16 KiB (the longest, a 2 000-character message, is 8 000 bytes of UTF-8).
  registerMultipart(
    app.getHttpAdapter().getInstance(),
    app.get<Map<string, Operation>>(OPERATIONS),
    {
      maxFileBytes: MAX_ATTACHMENT_BYTES,
      maxFieldBytes: 16 * 1024,
    },
  );
  await app.register(fastifyHelmet);
  await app.register(fastifyCookie);
  // S7 (#161): one log line per request, for every answer (a 404 or a refusal of the framework too).
  app.getHttpAdapter().getInstance().addHook("onResponse", requestLogHook);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}
