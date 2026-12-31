import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Logger } from "@nestjs/common";
import busboy from "busboy";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ipKey } from "../auth/ip.ts";
import { ApiError, type FieldError } from "./errors.ts";
import type { Operation } from "./spec.ts";
import { isRedisLost } from "../auth/redis.ts";

/**
 * A file part, read whole into memory (at most `maxFileBytes`) with its sha256. Its declared type is not kept. `name` is what the
 * sender calls it (shown back by the import report, MER5): never a path, never a type.
 */
export type Upload = { field: string; bytes: Buffer; size: number; sha256: string; name?: string };

declare module "fastify" {
  interface FastifyInstance {
    /** The slots in use (read by the tests and the shutdown log). */
    multipartControl: MultipartControl;
  }
  interface FastifyRequest {
    /** Set by the multipart parser only (an empty list when the form has no file). */
    uploads?: Upload[];
  }
}

export type MultipartLimits = {
  /** The size of one file; one byte more is refused while reading (GH-27: MAX_ATTACHMENT_BYTES). */
  maxFileBytes: number;
  /** Operations whose contract allows another file size than `maxFileBytes` (MER5: the import takes 10 MB). */
  maxFileBytesByOperation?: ReadonlyMap<string, number>;
  /** The size of one text field (bytes). */
  maxFieldBytes: number;
  /**
   * Review S1 (a): how many multipart requests may be read, or be in the route, at the same time. The one over it is answered 429 at
   * once and its body is never read into memory. Without it, no value is enforced.
   */
  maxInFlight?: number;
  /**
   * Operations with their own slots (operationId to cap): each counts in its own counter and never takes a shared one, so a held body
   * on one of them does not fill the others.
   */
  ownSlots?: ReadonlyMap<string, number>;
  /**
   * An operation may also cap the slots one address holds (operationId to cap), of its own slots or of the shared ones, keyed by
   * `ipKey`; over it, 429 too (#241).
   */
  slotsPerIp?: ReadonlyMap<string, number>;
  /** Review S1 (c): the whole body must arrive within this time (ms), else the request is destroyed. */
  readDeadlineMs?: number;
  /**
   * Review S1 (b): a cheap per-client count made before the body is read (an `onRequest` hook). It counts every multipart POST, valid
   * or not, so its limit is higher than the service's own one (the 400-then-429 order of the service holds for normal use).
   */
  ipGate?: (ip: string, operationId: string) => Promise<{ allowed: boolean; retryAfterMs: number }>;
  /**
   * Operations that take neither the per-IP gate nor an in-flight slot (the busboy size limits and the read deadline still apply).
   * For an authenticated route (the driver photo): drivers share carrier CGNAT addresses with the public contact form, so they
   * must not share its bucket or its slots (review GH-230 B2).
   */
  ungated?: ReadonlySet<string>;
  /**
   * RFC 8058: operations with no request body in the contract that a mail provider may still send a multipart form to. It is read within
   * `maxFieldBytes` and the read deadline, and thrown away. The same for a urlencoded one, which every other route refuses (415).
   */
  ignoredBody?: ReadonlySet<string>;
};

/** What the tests read and what the app can log. */
export type MultipartControl = {
  /** The shared slots in use, or those of an operation that has its own (`ownSlots`). */
  inFlight: (operationId?: string) => number;
};

/** The Fastify path of a contract path: `/v1/x/{id}` becomes `/v1/x/:id`. */
// eslint-disable-next-line regexp/no-super-linear-move -- the paths of the contract
const fastifyPath = (path: string) => path.replace(/\{([^}]+)\}/g, ":$1");

const log = new Logger("Multipart");

const refuse = (fields: FieldError[]) => new ApiError("VALIDATION_FAILED", fields);

/**
 * GH-27: `multipart/form-data`, only for the operations whose contract body is multipart (any other route answers it like any other
 * unsupported type). The limits are enforced by the parser while the bytes arrive, never read from a header: a file one byte over
 * `maxFileBytes` stops the read and answers 400 (`<field>`, `tooLarge`), a second file 400 (`<field>`, `tooMany`), a file part under a
 * name the contract does not declare as binary 400 (`<name>`, `unexpectedFile`), a text field sent twice 400 (`<name>`, `duplicate`),
 * a text field over `maxFieldBytes` 400 (`<name>`, `maxLength`). The text fields become `req.body` (strings, checked against the
 * contract by the guard; digits only in an integer property become that integer) and the files `req.uploads`.
 */
/** After a refusal, how much more of the body is read before the connection is closed. */
const DRAIN_MAX_BYTES = 1024 * 1024;

/** A refused body is dropped without being kept: read and thrown away up to DRAIN_MAX_BYTES, then the connection is closed. */
export function dropBody(
  body: NodeJS.ReadableStream,
  raw: IncomingMessage,
  deadlineMs: number | undefined,
): void {
  let dropped = 0;
  body.on("data", (chunk: Buffer) => {
    dropped += chunk.length;
    if (dropped > DRAIN_MAX_BYTES) raw.destroy();
  });
  body.resume();
  // A refused body that is sent slowly does not keep the socket open for ever either. #241: the timer goes with the request, so it
  // never cuts a connection that has moved on to another one.
  if (deadlineMs && !raw.closed) {
    const timer = setTimeout(() => raw.destroy(), deadlineMs);
    timer.unref();
    raw.once("close", () => clearTimeout(timer));
  }
}

type Done = (err: Error | null, body?: unknown) => void;

/** SEC1: what the filter turns into a 415: a body the API does not read. */
export const unsupportedBody = (): Error =>
  Object.assign(new Error("Unsupported Media Type"), { statusCode: 415 });

/**
 * SEC1: the parser of every type the API does not read: 415 at the first byte. A request with no body passes whatever type it announces
 * (Android adds `application/x-www-form-urlencoded` to a POST that has none).
 */
export function refuseUnlessEmpty(
  req: FastifyRequest,
  payload: NodeJS.ReadableStream,
  done: Done,
  deadlineMs: number | undefined,
): void {
  // An unknown route says so (404), whatever the body.
  if (req.is404) {
    dropBody(payload, req.raw, deadlineMs);
    done(null);
    return;
  }
  let finished = false;
  const finish = (err: Error | null) => {
    if (finished) return;
    finished = true;
    if (err) dropBody(payload, req.raw, deadlineMs);
    done(err);
  };
  payload.once("data", () => finish(unsupportedBody()));
  payload.once("end", () => finish(null));
  payload.once("error", () => finish(unsupportedBody()));
}

export function registerMultipart(
  fastify: FastifyInstance,
  operations: Map<string, Operation>,
  limits: MultipartLimits,
): MultipartControl {
  const routes = new Map<string, Operation>();
  for (const op of operations.values())
    if (op.multipart) routes.set(`${op.method} ${fastifyPath(op.path)}`, op);
  const routeOf = (req: FastifyRequest) =>
    routes.get(`${req.method} ${req.routeOptions.url ?? ""}`);

  // Review S1 (a): the slots. A slot is taken in the parser before the body is piped and given back when the response is closed,
  // whatever ended it (answer sent, error, client gone, socket destroyed): `reply.raw` always emits `close`.
  // The shared counter is under `undefined`; an operation of `ownSlots` is under its id.
  const used = new Map<string | undefined, number>();
  const inFlight = (operationId?: string) =>
    used.get(
      operationId !== undefined && limits.ownSlots?.has(operationId) ? operationId : undefined,
    ) ?? 0;
  const take = (operationId: string, by: 1 | -1) =>
    used.set(
      limits.ownSlots?.has(operationId) ? operationId : undefined,
      inFlight(operationId) + by,
    );
  // The slots one address holds, under "<operationId> <ipKey>"; an entry at 0 is removed.
  const usedByIp = new Map<string, number>();
  const holds = new WeakMap<IncomingMessage, { held: boolean; closed: boolean; ipSlot?: string }>();
  fastify.addHook("onRequest", async (req, reply) => {
    const op = routeOf(req);
    if (!op) return;
    if (limits.ungated?.has(op.operationId)) return;
    const hold: { held: boolean; closed: boolean; ipSlot?: string } = {
      held: false,
      closed: false,
    };
    holds.set(req.raw, hold);
    reply.raw.once("close", () => {
      hold.closed = true;
      if (hold.held) {
        hold.held = false;
        take(op.operationId, -1);
        if (hold.ipSlot !== undefined) {
          const left = (usedByIp.get(hold.ipSlot) ?? 1) - 1;
          if (left > 0) usedByIp.set(hold.ipSlot, left);
          else usedByIp.delete(hold.ipSlot);
        }
      }
    });
    // Review S1 (b): before any byte is read.
    if (limits.ipGate) {
      // #241: a gate that cannot count (Redis down) refuses, it never lets the body be read uncounted. No IP in the line.
      const r = await limits.ipGate(req.ip, op.operationId).catch((error: unknown) => {
        dropBody(req.raw, req.raw, limits.readDeadlineMs);
        // T59: a lost Redis is the filter's 503, with its Retry-After and its one log line.
        if (isRedisLost(error)) throw error;
        log.warn(`multipart gate unavailable: ${op.operationId}`);
        throw new ApiError("PROVIDER_UNAVAILABLE");
      });
      if (!r.allowed) {
        dropBody(req.raw, req.raw, limits.readDeadlineMs);
        throw new ApiError("TOO_MANY_ATTEMPTS", [], Math.max(1, Math.ceil(r.retryAfterMs / 1000)));
      }
    }
  });

  const ignored = new Set(
    [...operations.values()]
      .filter((op) => limits.ignoredBody?.has(op.operationId))
      .map((op) => `${op.method} ${fastifyPath(op.path)}`),
  );
  const isIgnored = (req: FastifyRequest) =>
    ignored.has(`${req.method} ${req.routeOptions.url ?? ""}`);
  /** Reads the body to its end without keeping it. */
  const drain = (
    req: FastifyRequest,
    payload: NodeJS.ReadableStream,
    done: (err: Error | null) => void,
  ) => {
    let size = 0;
    let finished = false;
    const finish = (err: Error | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      if (err) dropBody(payload, req.raw, limits.readDeadlineMs);
      done(err);
    };
    const invalid = () => finish(refuse([{ name: "body", reason: "invalidBody" }]));
    const deadline = limits.readDeadlineMs
      ? setTimeout(() => {
          invalid();
          req.raw.destroy();
        }, limits.readDeadlineMs)
      : undefined;
    req.raw.once("close", () => {
      if (!req.raw.complete) invalid();
    });
    payload.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limits.maxFieldBytes) invalid();
    });
    payload.on("end", () => finish(null));
    payload.on("error", invalid);
  };
  // SEC1: read only for the operations of `ignoredBody`.
  fastify.addContentTypeParser(
    "application/x-www-form-urlencoded",
    (req: FastifyRequest, payload: NodeJS.ReadableStream, done: Done) =>
      isIgnored(req)
        ? drain(req, payload, done)
        : refuseUnlessEmpty(req, payload, done, limits.readDeadlineMs),
  );
  fastify.addContentTypeParser(
    "multipart/form-data",
    (
      req: FastifyRequest,
      payload: NodeJS.ReadableStream,
      done: (err: Error | null, body?: unknown) => void,
    ) => {
      if (isIgnored(req)) return drain(req, payload, done);
      const op = routeOf(req);
      if (!op?.multipart) {
        refuseUnlessEmpty(req, payload, done, limits.readDeadlineMs);
        return;
      }
      const fileFields = op.multipart.fileFields;
      const textFields = op.multipart.textFields;
      const integerFields = op.multipart.integerFields;
      const maxFileBytes =
        limits.maxFileBytesByOperation?.get(op.operationId) ?? limits.maxFileBytes;
      let finished = false;
      let deadline: NodeJS.Timeout | undefined;
      const finish = (err: Error | null, body?: unknown) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        if (err) {
          payload.unpipe();
          // Drop what the client still sends, so the answer goes out once the request ends; past DRAIN_MAX_BYTES or the read
          // deadline the connection is closed (review S4: a refused body is not read on for minutes).
          dropBody(payload, req.raw, limits.readDeadlineMs);
        }
        done(err, body);
      };

      // Review S1 (a): full, answered at once; `finish` does not pipe the body, it only drops it (nothing is buffered).
      const hold = holds.get(req.raw);
      if (hold && !hold.closed) {
        const cap = limits.ownSlots?.get(op.operationId) ?? limits.maxInFlight;
        const ipCap = limits.slotsPerIp?.get(op.operationId);
        const ipSlot = ipCap === undefined ? undefined : `${op.operationId} ${ipKey(req.ip)}`;
        const ipFull = ipSlot !== undefined && (usedByIp.get(ipSlot) ?? 0) >= ipCap!;
        if (ipFull || (cap !== undefined && inFlight(op.operationId) >= cap)) {
          finish(new ApiError("TOO_MANY_ATTEMPTS", [], 1));
          return;
        }
        hold.held = true;
        take(op.operationId, 1);
        if (ipSlot !== undefined) {
          hold.ipSlot = ipSlot;
          usedByIp.set(ipSlot, (usedByIp.get(ipSlot) ?? 0) + 1);
        }
      }
      // Review S1 (c): a body that does not arrive in time (a slow sender) is cut. A client that leaves before the end is the
      // same case, answered at once.
      if (limits.readDeadlineMs) {
        deadline = setTimeout(() => {
          finish(refuse([{ name: "body", reason: "invalidBody" }]));
          req.raw.destroy();
        }, limits.readDeadlineMs);
      }
      req.raw.once("close", () => {
        if (!req.raw.complete) finish(refuse([{ name: "body", reason: "invalidBody" }]));
      });

      let bb: busboy.Busboy;
      try {
        bb = busboy({
          headers: req.headers as busboy.BusboyConfig["headers"],
          // a file name is UTF-8 as browsers send it (the default would read Arabic and accents as latin1)
          defParamCharset: "utf8",
          limits: {
            // busboy marks a file truncated as soon as it REACHES the limit: one byte more, so exactly maxFileBytes passes and
            // maxFileBytes + 1 is refused (the read stops there: nothing past it is kept).
            fileSize: maxFileBytes + 1,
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
      const body: Record<string, string | number> = {};
      const uploads: Upload[] = [];
      const reading: Promise<void>[] = [];

      // busboy types the name as a string but gives undefined for `name=""`: the answer would then have no field name.
      const unnamed = (name: string | undefined): boolean => name === undefined || name === "";

      bb.on("file", (name, stream, info) => {
        if (unnamed(name)) {
          stream.resume();
          finish(refuse([{ name: "body", reason: "invalidBody" }]));
          return;
        }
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
              // Review S5: a browser sends a file input with no file chosen as a part with an empty (or no) file name and no bytes:
              // that is "no file", whichever way the parser reports it. A real name with no bytes is still a file (badType later).
              const noFileChosen = size === 0 && !info.filename;
              if (!(stream as { truncated?: boolean }).truncated && !noFileChosen)
                uploads.push({
                  field: name,
                  bytes: Buffer.concat(chunks, size),
                  size,
                  sha256: hash.digest("hex"),
                  name: info.filename,
                });
              resolve();
            });
          }),
        );
      });
      bb.on("field", (name, value, info) => {
        if (info.nameTruncated || unnamed(name))
          return finish(refuse([{ name: "body", reason: "invalidBody" }]));
        if (info.valueTruncated) return finish(refuse([{ name, reason: "maxLength" }]));
        if (fileFields.has(name)) return finish(refuse([{ name, reason: "type" }]));
        if (Object.hasOwn(body, name)) return finish(refuse([{ name, reason: "duplicate" }]));
        // anything but plain digits stays a string: the guard answers 400 `type`
        const integer = integerFields?.has(name) && /^\d+$/.test(value) ? Number(value) : null;
        body[name] = integer !== null && Number.isSafeInteger(integer) ? integer : value;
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
  const control: MultipartControl = { inFlight };
  fastify.decorate("multipartControl", control);
  return control;
}
