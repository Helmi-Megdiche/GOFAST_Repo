import type { ErrorBody } from "@fastgo/contract";

/** Thrown when the request or its answer was lost (cut, timeout). The port turns it into `unavailable`, never into a result. */
export class NetworkError extends Error {
  constructor() {
    super("network");
    this.name = "NetworkError";
  }
}

export function asErrorBody(value: unknown): ErrorBody | null {
  if (typeof value !== "object" || value === null) return null;
  const error = (value as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return null;
  return typeof (error as { code?: unknown }).code === "string" ? (value as ErrorBody) : null;
}
