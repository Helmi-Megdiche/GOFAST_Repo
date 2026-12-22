import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import type { Answer } from "../http/idempotency.ts";

/** R202: the database store, whose `complete` can be made to fail after the handler committed (a lost connection). */
export class FlakyStore extends DbIdempotencyStore {
  failComplete = false;
  override async complete(scope: string, token: string, answer: Answer, owner?: string) {
    if (this.failComplete) throw new Error("connection lost");
    return super.complete(scope, token, answer, owner);
  }
}
