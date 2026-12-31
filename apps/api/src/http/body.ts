import type { FastifyInstance, FastifyRequest } from "fastify";
import { refuseUnlessEmpty, unsupportedBody } from "./multipart.ts";

type Done = (err: Error | null, body?: unknown) => void;

/** RFC 8259: no byte-order mark. `ignoreBOM` keeps one in the text, so that it is seen here. */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const CHARSET = /;\s*charset\s*=\s*"?([^";\s]*)/i;

/** The text of a JSON body, or null when it is not UTF-8 without a mark (a NUL is UTF-16 or UTF-32: JSON has none). */
function jsonText(contentType: string, body: Buffer): string | null {
  const charset = CHARSET.exec(contentType)?.[1];
  if (charset !== undefined && !/^utf-?8$/i.test(charset)) return null;
  if (body.includes(0)) return null;
  try {
    const text = UTF8.decode(body);
    return text.startsWith("\uFEFF") ? null : text;
  } catch {
    return null;
  }
}

/**
 * SEC1: a body is read as `application/json` in UTF-8, or as multipart where the contract declares it (`registerMultipart`, after this
 * call). Anything else is 415 before any guard or handler (`refuseUnlessEmpty`). Replaces Nest's parsers (`bodyParser: false`) and Fastify's.
 */
export function registerJsonBodies(fastify: FastifyInstance, dropAfterMs: number): void {
  const parse = fastify.getDefaultJsonParser("error", "error");
  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (req: FastifyRequest, body: Buffer, done: Done) => {
      const text = jsonText(String(req.headers["content-type"]), body);
      if (text === null) return done(req.is404 ? null : unsupportedBody());
      void parse(req, text, done);
    },
  );
  fastify.addContentTypeParser("*", (req: FastifyRequest, payload, done: Done) =>
    refuseUnlessEmpty(req, payload, done, dropAfterMs),
  );
}
