import { createHash } from "node:crypto";
import busboy from "busboy";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ApiError, type FieldError } from "./errors.ts";
import type { Operation } from "./spec.ts";

/** A file part, read whole into memory (at most `maxFileBytes`) with its sha256. Its name and declared type are not kept. */
export type Upload = { field: string; bytes: Buffer; size: number; sha256: string };

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the multipart parser only (an empty list when the form has no file). */
    uploads?: Upload[];
  }
}

export type MultipartLimits = {
  /** The size of one file; one byte more is refused while reading (GH-27: MAX_ATTACHMENT_BYTES). */
  maxFileBytes: number;
  /** The size of one text field (bytes). */
  maxFieldBytes: number;
};

/** The Fastify path of a contract path: `/v1/x/{id}` becomes `/v1/x/:id`. */
const fastifyPath = (path: string) => path.replace(/\{([^}]+)\}/g, ":$1");

const refuse = (fields: FieldError[]) => new ApiError("VALIDATION_FAILED", fields);

/**
 * GH-27: `multipart/form-data`, only for the operations whose contract body is multipart (any other route answers it like any other
 * unsupported type). The limits are enforced by the parser while the bytes arrive, never read from a header: a file one byte over
 * `maxFileBytes` stops the read and answers 400 (`<field>`, `tooLarge`), a second file 400 (`<field>`, `tooMany`), a file part under a
 * name the contract does not declare as binary 400 (`<name>`, `unexpectedFile`), a text field sent twice 400 (`<name>`, `duplicate`),
 * a text field over `maxFieldBytes` 400 (`<name>`, `maxLength`). The text fields become `req.body` (strings, checked against the
 * contract by the guard) and the files `req.uploads`.
 */
/** After a refusal, how much more of the body is read before the connection is closed. */
const DRAIN_MAX_BYTES = 1024 * 1024;

export function registerMultipart(
  fastify: FastifyInstance,
  operations: Map<string, Operation>,
  limits: MultipartLimits,
): void {
  const routes = new Map<string, Operation>();
  for (const op of operations.values())
    if (op.multipart) routes.set(`${op.method} ${fastifyPath(op.path)}`, op);

  fastify.addContentTypeParser(
    "multipart/form-data",
    (
      req: FastifyRequest,
      payload: NodeJS.ReadableStream,
      done: (err: Error | null, body?: unknown) => void,
    ) => {
      const op = routes.get(`${req.method} ${req.routeOptions.url ?? ""}`);
      if (!op?.multipart) {
        const e = Object.assign(new Error("Unsupported Media Type"), { statusCode: 415 });
        done(e);
        return;
      }
      const fileFields = op.multipart.fileFields;
      const textFields = op.multipart.textFields;
      let finished = false;
      const finish = (err: Error | null, body?: unknown) => {
        if (finished) return;
        finished = true;
        if (err) {
          payload.unpipe();
          // Drain what the client still sends, so the answer goes out once the request ends; but past DRAIN_MAX_BYTES the
          // connection is closed (review S4: a refused body is not read on for minutes).
          let drained = 0;
          payload.on("data", (chunk: Buffer) => {
            drained += chunk.length;
            if (drained > DRAIN_MAX_BYTES) req.raw.destroy();
          });
          payload.resume();
        }
        done(err, body);
      };

      let bb: busboy.Busboy;
      try {
        bb = busboy({
          headers: req.headers as busboy.BusboyConfig["headers"],
          limits: {
            // busboy marks a file truncated as soon as it REACHES the limit: one byte more, so exactly maxFileBytes passes and
            // maxFileBytes + 1 is refused (the read stops there: nothing past it is kept).
            fileSize: limits.maxFileBytes + 1,
            files: 1,
            fields: textFields.size,
            // busboy emits `partsLimit` when the count REACHES the limit (and `fieldsLimit`, `filesLimit` only past it): every text
            // field and one file make textFields.size + 1 parts, so the limit is one more and reaching it means one part too many.
            parts: textFields.size + 2,
            fieldSize: limits.maxFieldBytes + 1, // same rule as fileSize
            fieldNameSize: 100,
            headerPairs: 20,
          },
        });
      } catch {
        finish(refuse([{ name: "body", reason: "invalidBody" }]));
        return;
      }
      const body: Record<string, string> = {};
      const uploads: Upload[] = [];
      const reading: Promise<void>[] = [];

      bb.on("file", (name, stream) => {
        if (!fileFields.has(name)) {
          stream.resume();
          finish(refuse([{ name, reason: "unexpectedFile" }]));
          return;
        }
        const hash = createHash("sha256");
        const chunks: Buffer[] = [];
        let size = 0;
        reading.push(
          new Promise<void>((resolve) => {
            stream.on("data", (chunk: Buffer) => {
              size += chunk.length;
              hash.update(chunk);
              chunks.push(chunk);
            });
            stream.on("limit", () => {
              stream.resume();
              finish(refuse([{ name, reason: "tooLarge" }]));
            });
            stream.on("close", () => {
              if (!(stream as { truncated?: boolean }).truncated)
                uploads.push({
                  field: name,
                  bytes: Buffer.concat(chunks, size),
                  size,
                  sha256: hash.digest("hex"),
                });
              resolve();
            });
          }),
        );
      });
      bb.on("field", (name, value, info) => {
        if (info.nameTruncated) return finish(refuse([{ name: "body", reason: "invalidBody" }]));
        if (info.valueTruncated) return finish(refuse([{ name, reason: "maxLength" }]));
        if (fileFields.has(name)) return finish(refuse([{ name, reason: "type" }]));
        if (Object.hasOwn(body, name)) return finish(refuse([{ name, reason: "duplicate" }]));
        body[name] = value;
      });
      bb.on("filesLimit", () =>
        finish(refuse([{ name: [...fileFields][0] ?? "file", reason: "tooMany" }])),
      );
      bb.on("fieldsLimit", () => finish(refuse([{ name: "body", reason: "tooMany" }])));
      bb.on("partsLimit", () => finish(refuse([{ name: "body", reason: "tooMany" }])));
      bb.on("error", () => finish(refuse([{ name: "body", reason: "invalidBody" }])));
      bb.on("close", () => {
        void Promise.all(reading).then(() => {
          if (finished) return;
          req.uploads = uploads;
          finish(null, body);
        });
      });
      payload.on("error", () => finish(refuse([{ name: "body", reason: "invalidBody" }])));
      payload.pipe(bb);
    },
  );
}
