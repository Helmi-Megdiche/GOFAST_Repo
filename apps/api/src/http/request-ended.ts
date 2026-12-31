import type { FastifyReply } from "fastify";

/** Aborted when the connection closes before the answer has been sent: nobody reads it any more. */
export function requestEnded(reply: FastifyReply): AbortSignal {
  const ended = new AbortController();
  const { raw } = reply;
  if (raw.destroyed) ended.abort();
  else
    raw.once("close", () => {
      if (!raw.writableFinished) ended.abort();
    });
  return ended.signal;
}
