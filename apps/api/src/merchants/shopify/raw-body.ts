import { Readable } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";

declare module "fastify" {
  interface FastifyRequest {
    /** XC8: the bytes as Shopify signed them, on the webhook route only. */
    rawBody?: Buffer;
  }
}

/** A `preParsing` hook for the one route that checks a signature over the raw bytes; the parsing itself stays the usual one. */
export async function keepRawBody(
  req: FastifyRequest,
  _reply: FastifyReply,
  payload: AsyncIterable<Buffer>,
): Promise<Readable> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of payload) {
    size += chunk.length;
    if (size > req.routeOptions.bodyLimit)
      throw Object.assign(new Error("Request body is too large"), {
        statusCode: 413,
        code: "FST_ERR_CTP_BODY_TOO_LARGE",
      });
    chunks.push(chunk);
  }
  req.rawBody = Buffer.concat(chunks);
  const again = Object.assign(new Readable({ read() {} }), {
    receivedEncodedLength: req.rawBody.length,
  });
  again.push(req.rawBody);
  again.push(null);
  return again;
}
