import type { FastifyRequest } from "fastify";
export type { Operation } from "./spec.ts";

export const OPERATIONS = Symbol("fastgo:operations");

/**
 * Optional: per operation id, what to do when the guard is about to refuse the input of a request (400). The public tracking uses it to
 * count a malformed number as a miss (T11), since the guard answers before the route runs. The hook may throw (429) instead.
 */
export const ON_INVALID_INPUT = Symbol("fastgo:on-invalid-input");
export type InvalidInputHooks = Record<string, (req: FastifyRequest) => Promise<void>>;

/**
 * Optional (GH-27 review S1 b): the per-IP count made before a multipart body is read. Provided by the module that owns the rate limiter
 * (the contact form); the app reads it with `strict: false` and runs without when no module gives one.
 */
export const MULTIPART_IP_GATE = Symbol("fastgo:multipart-ip-gate");
export type MultipartIpGate = (
  ip: string,
  operationId: string,
) => Promise<{ allowed: boolean; retryAfterMs: number }>;

/** T60: the STAFF_ACCESS setting (door.ts). Not provided: `any`. */
export const STAFF_ACCESS = Symbol("fastgo:staff-access");
