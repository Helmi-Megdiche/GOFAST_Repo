import { randomUUID } from "node:crypto";
import fastifyCookie from "@fastify/cookie";
import type { FastifyReply, FastifyRequest } from "fastify";
import fastifyHelmet from "@fastify/helmet";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { AppModule, type AppOptions } from "./app.module.ts";
import { MAX_ATTACHMENT_BYTES } from "@fastgo/domain";
import { errorMessage } from "./http/messages.ts";
import { registerJsonBodies } from "./http/body.ts";
import { requestLogHook } from "./http/request-log.ts";
import { registerMultipart } from "./http/multipart.ts";
import { keepRawBody } from "./merchants/shopify/raw-body.ts";
import {
  MULTIPART_IP_GATE,
  type MultipartIpGate,
  OPERATIONS,
  type Operation,
} from "./http/tokens.ts";
import { PROVISIONAL } from "./provisional.ts";

/** The per-IP gate a module gave as a provider (review S1 b), if any. */
function gateOf(options: AppOptions): MultipartIpGate | undefined {
  const given = (options.providers ?? []).find(
    (p) => typeof p === "object" && "provide" in p && p.provide === MULTIPART_IP_GATE,
  );
  return given && "useValue" in given ? (given.useValue as MultipartIpGate) : undefined;
}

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
    // SEC1: the API registers its own body parsers, below.
    { logger: process.env.NODE_ENV === "test" ? false : undefined, bodyParser: false },
  );
  // FIN-11: the statement import carries up to 700 000 characters of a file, over 1 MiB in Arabic. This one route takes 4 MiB.
  app
    .getHttpAdapter()
    .getInstance()
    .addHook("onRoute", (route) => {
      if (route.method === "POST" && route.url === "/v1/bank-statements")
        route.bodyLimit = 4 * 1_048_576;
      // XC8 (PRO-08): Shopify signs the raw bytes of its events; kept on this one route only.
      if (route.method === "POST" && route.url === "/v1/shopify/webhooks")
        route.preParsing = keepRawBody;
    });
  registerJsonBodies(
    app.getHttpAdapter().getInstance(),
    options.multipart?.readDeadlineMs ?? PROVISIONAL.multipartReadDeadlineMs,
  );
  // GH-27: multipart bodies, only on the operations whose contract body is multipart; one file of at most MAX_ATTACHMENT_BYTES
  // (5 MB, FE-06), enforced while reading. A text field: 16 KiB (the longest, a 2 000-character message, is 8 000 bytes of UTF-8).
  registerMultipart(
    app.getHttpAdapter().getInstance(),
    app.get<Map<string, Operation>>(OPERATIONS),
    {
      maxFileBytes: MAX_ATTACHMENT_BYTES,
      // MER5 (PRO-02, GOFAST answers "Import"): the file of an order import may hold 10 MB.
      maxFileBytesByOperation: new Map([["createOrderImport", PROVISIONAL.importMaxBytes]]),
      maxFieldBytes: 16 * 1024,
      // Review S1: the caps on reading (PROVISIONAL, with their source lines), each one replaceable by the tests through `options`.
      maxInFlight: options.multipart?.maxInFlight ?? PROVISIONAL.multipartMaxInFlight,
      readDeadlineMs: options.multipart?.readDeadlineMs ?? PROVISIONAL.multipartReadDeadlineMs,
      // GH-413: claim uploads have their own slots: a slow scan of theirs never closes the contact form, nor the reverse.
      ownSlots: new Map([
        [
          "createTicketAttachment",
          options.multipart?.claimUploadsMaxInFlight ?? PROVISIONAL.claimUploadsMaxInFlight,
        ],
        // GES-02: the documents of the library have their own slots, with the limit of the claim uploads.
        [
          "createDocument",
          options.multipart?.claimUploadsMaxInFlight ?? PROVISIONAL.claimUploadsMaxInFlight,
        ],
        // GH-62: the public documents of a driver application have their own slots too.
        ["addDriverApplicationDocument", PROVISIONAL.driverApplicationUploadsMaxInFlight],
      ]),
      slotsPerIp: new Map([
        ["addDriverApplicationDocument", PROVISIONAL.driverApplicationUploadsMaxInFlightPerIp],
        // #241: the public contact form reads in the shared slots; one address holds a few of them at most.
        [
          "createContactRequest",
          options.multipart?.contactReadsMaxInFlightPerIp ??
            PROVISIONAL.contactReadsMaxInFlightPerIp,
        ],
      ]),
      ipGate: gateOf(options),
      // GH-230 B2: the driver's photo is authenticated; it shares neither the contact form's per-IP count nor its slots. The same
      // for the payment proof and the order import. A claim upload (`ownSlots` above) still counts in the per-IP gate.
      ungated: new Set(["createMissionPhoto", "uploadPaymentProof", "createOrderImport"]),
      // BO-18 (RFC 8058): the form of the unsubscribe button of a mailbox.
      ignoredBody: new Set(["oneClickOfferOptOut"]),
    },
  );
  await app.register(fastifyHelmet);
  await app.register(fastifyCookie);
  // S7 (#161): one log line per request, for every answer (a 404 or a refusal of the framework too).
  app.getHttpAdapter().getInstance().addHook("onResponse", requestLogHook);
  if (options.httpMetrics)
    app.getHttpAdapter().getInstance().addHook("onResponse", options.httpMetrics);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}
