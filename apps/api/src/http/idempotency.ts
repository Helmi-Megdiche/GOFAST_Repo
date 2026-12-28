import { createHash, randomUUID } from "node:crypto";
import {
  type CallHandler,
  type ExecutionContext,
  Inject,
  Injectable,
  Logger,
  type NestInterceptor,
} from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { type Observable, defer, lastValueFrom } from "rxjs";
import { keyedCall } from "../db/keyed-call.ts";
import { PROVISIONAL } from "../provisional.ts";
import { ANSWER_LOST_FIELDS, ApiError, BUSY_FIELDS } from "./errors.ts";
import "./multipart.ts";

export type Answer = { status: number; body: unknown };

/** What `begin` found for a scope (account, route, key). */
export type Begin =
  | { kind: "new"; token: string } // the caller holds the lease now and must call `complete` or `abort` with this token
  | { kind: "replay"; answer: Answer } // same content, finished: answer again
  | { kind: "conflict" } // same key, other content
  | { kind: "running" } // same content, the first call has not ended: wait and ask again
  | { kind: "lost" }; // GH-438: the first call wrote, kept no answer and its lock ended: nothing is run again

/**
 * GH-438 (R202): the operations that may run again after a lost answer, because it does no harm. Most keep their scope with what
 * they write and find the first result. An operation joins this list only once a second run is proved harmless.
 */
export const SAFE_TO_RUN_AGAIN: ReadonlySet<string> = new Set([
  "createOrder", // core.orders.idempotency_scope: `madeBefore` and `guestMadeBefore` (orders.service.ts)
  "createPartnerOrder", // the same for a live key; `core.partner_test_orders.scope` for a test key
  "orderRecurringDay", // core.recurring_order_days: a day already ordered answers its order (recurring.service.ts)
  "createOrderImport", // the report and the orders of the lines have ids made from the scope (imports.service.ts)
  "createPayment", // gestion.entry_keys (0098)
  "createRefund", // gestion.entry_keys (0098)
  // SUI-08: core.store_masked_call finds the row of the same key: it rings nobody again and answers callUnknown, or the first answer.
  "createOrderCall",
  "createMissionCall",
  "proposeCreditNote", // gestion.entry_keys (0100)
  // The driver app keeps these two in its offline queue and sends them again: `answerLost` would block the queue behind them.
  "enterMissionCash", // the mission's entry exists: 409 `alreadyEntered`, nothing written, and the queue moves on
  "createMissionPhoto", // a second copy of the photo, which no proof names; the queue uses the one it is given
]);

/**
 * Keeps the first answer of a keyed request for 24 h (R202). `begin` is atomic: of two callers with
 * the same scope exactly one gets `new`. Every method is async so that the database store of PR 3
 * (unique index on account, route and key; `INSERT ... ON CONFLICT`) implements the same contract
 * and several instances of the API share it. A `running` row older than the lock time counts as
 * abandoned (a crashed process) and is handed to the next caller as `new` with a new token; `complete`
 * and `abort` act only when the token is still the row's, so a slow first call cannot overwrite or
 * delete the answer of the call that took over. The lock time must exceed the longest handler.
 *
 * GH-438: a durable store is also told by each transaction of the call that it wrote (`applied`, db.ts). Such an abandoned
 * row is handed on only when `rerunnable` (SAFE_TO_RUN_AGAIN); otherwise `begin` answers `lost`.
 */
export abstract class IdempotencyStore {
  /** Its keys live in the database, so the handler's transactions mark them. The memory store's do not. */
  readonly durable: boolean = false;
  abstract begin(scope: string, fingerprint: string, rerunnable?: boolean): Promise<Begin>;
  /**
   * Stores the answer of the call that got `new`. False when the lease was lost (another call took over). `owner` is the
   * account the answer belongs to when the scope does not say it (a guest order, #181), so closing it erases the answer.
   */
  abstract complete(scope: string, token: string, answer: Answer, owner?: string): Promise<boolean>;
  /** The call failed: forget the key so the same key can be tried again. */
  abstract abort(scope: string, token: string): Promise<void>;
  /** RV-18: the stored answers of a closed account are erased. Returns how many. */
  abstract purgeAccount(accountId: string): Promise<number>;
  /** Removes what is past 24 h (a job of the `worker`). Returns how many. */
  abstract purgeExpired(): Promise<number>;
}

type Entry = {
  fingerprint: string;
  expiresAt: number;
  lockedUntil: number;
  token: string;
  answer?: Answer;
};

/**
 * ONE PROCESS ONLY: two instances of the API would not see each other's keys. It is for the tests
 * and for the skeleton; production binds the database store (PR 3).
 */
export class MemoryIdempotencyStore extends IdempotencyStore {
  private readonly entries = new Map<string, Entry>();
  constructor(
    private readonly now: () => number = Date.now,
    private readonly lockMs = 300_000,
  ) {
    super();
  }

  override async begin(scope: string, fingerprint: string): Promise<Begin> {
    const now = this.now();
    const e = this.entries.get(scope);
    if (e && e.expiresAt > now) {
      if (e.fingerprint !== fingerprint) return { kind: "conflict" };
      if (e.answer) return { kind: "replay", answer: e.answer };
      if (e.lockedUntil > now) return { kind: "running" };
    }
    const token = randomUUID();
    this.entries.set(scope, {
      token,
      fingerprint,
      expiresAt: now + PROVISIONAL.idempotencyHours * 3_600_000,
      lockedUntil: now + this.lockMs,
    });
    return { kind: "new", token };
  }
  override async complete(scope: string, token: string, answer: Answer, _owner?: string) {
    const e = this.entries.get(scope);
    if (e?.token !== token) return false;
    e.answer = answer;
    return true;
  }
  override async abort(scope: string, token: string) {
    if (this.entries.get(scope)?.token === token) this.entries.delete(scope);
  }
  override async purgeAccount(accountId: string) {
    let n = 0;
    for (const k of [...this.entries.keys()]) {
      if (k.startsWith(`${accountId}|`)) {
        this.entries.delete(k);
        n += 1;
      }
    }
    return n;
  }
  override async purgeExpired() {
    const now = this.now();
    let n = 0;
    for (const [k, e] of [...this.entries]) {
      if (e.expiresAt <= now) {
        this.entries.delete(k);
        n += 1;
      }
    }
    return n;
  }
}

/** The scope of a keyed request: account, route and key (R202). Null when the route is not keyed or has no key. */
export const scopeOf = (req: FastifyRequest): string | null => {
  const op = req.operation;
  const key = req.headers["idempotency-key"];
  if (op?.replay !== "key" || typeof key !== "string") return null;
  const owner = req.actor?.accountId ?? guestScopeOf(req);
  // MER6 (PRO-01): a merchant's account is the company, and only an admin of it may invite: the stored answer of an invite is the
  // caller's own, so another member who sends the same key does not get it.
  const caller = op.operationId === "inviteTeamMember" ? `${req.actor!.userId}|` : "";
  // XA3 (PRO-07): the test keys have their own Idempotency-Keys (a UUID, so no live key can hold the mark).
  const test = req.actor?.apiKeyMode === "test" ? "test|" : "";
  if (owner) return `${owner}|${op.method} ${op.path}|${caller}${test}${key}`;
  // #181 (review S3): a guest with no proof is not keyed at all. Sharing `anonymous` would make two unrelated guests who send the same
  // key meet (an undocumented 409), and the interceptor would write a `running` row before the service refuses `phoneRequired`.
  if (op.roles.includes("guest")) return null;
  return `anonymous|${op.method} ${op.path}|${key}`;
};

/**
 * #181: a guest has no account yet. Its scope is a print of its own phone proof (a random id only that guest holds), so two
 * guests who send the same key never meet. No proof: the call is refused before anything is written.
 */
function guestScopeOf(req: FastifyRequest): string | null {
  if (req.actor) return null;
  return proofPrintOf(req);
}

/**
 * #181 R202 (supervisor B1): the scope this same call would have had as a guest, signed in or not, or null (no proof, or
 * a route closed to guests). A signed-in create looks it up too, after its own scope: the retry of a guest order made
 * after its 201 set the cookie (RV-39: the same key and bytes, now signed in as the light account) finds the first order
 * instead of making a second one. A signed-in call keeps its account's scope for everything else (KEY_REUSED included).
 */
export function guestScopeFor(req: FastifyRequest): string | null {
  const op = req.operation;
  const key = req.headers["idempotency-key"];
  if (op?.replay !== "key" || typeof key !== "string") return null;
  const print = proofPrintOf(req);
  return print ? `${print}|${op.method} ${op.path}|${key}` : null;
}

function proofPrintOf(req: FastifyRequest): string | null {
  if (!req.operation?.roles.includes("guest")) return null;
  const proof = (req.body as { phone_check_id?: unknown } | undefined)?.phone_check_id;
  if (typeof proof !== "string") return null;
  return `guest:${createHash("sha256").update(proof).digest("base64url")}`;
}

/** R202: until when a money entry remembers the scope of the call that made it (`gestion.entry_keys`). */
export const entryKeyExpiry = (at: Date): string =>
  new Date(at.getTime() + PROVISIONAL.idempotencyHours * 3_600_000).toISOString();

/** JSON with object keys sorted at every depth: key order in the body does not change the print. */
export const canonical = (value: unknown): string =>
  JSON.stringify(value ?? null, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );

/** Same call = same route template, same path and query values (any order), same body (any key order). */
export const fingerprint = (
  route: string,
  params: unknown,
  query: unknown,
  body: unknown,
): string =>
  createHash("sha256")
    .update(canonical([route, params, query, body]))
    .digest("hex");

const POLL_MS = 25; // first wait; it doubles up to POLL_MAX_MS, so a long first call is not hammered
const POLL_MAX_MS = 500;
/** The wait for a running call with the same key (30 s, the one source: the contract text says "the wait"). */
export const MAX_WAIT_MS = 30_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** The waits between the three tries of `complete` after a successful handler (under 1 s in all). */
const COMPLETE_RETRY_MS = [100, 300];

/**
 * Same key and same content: the first answer again, nothing done twice. Same key and other
 * content: 409 KEY_REUSED. A second call while the first runs waits and gets the same answer. Only a
 * successful answer is kept; a failed attempt can be tried again with the same key (also when an earlier
 * transaction of it had committed), except when the answer of a COMMIT was lost: then the key stays.
 * Once the handler has succeeded its effect is committed, so the key is never freed: if the answer cannot
 * be stored, it is given anyway, and a later call with the key is told `answerLost` (GH-438).
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(@Inject(IdempotencyStore) private readonly store: IdempotencyStore) {}

  private readonly log = new Logger("idempotency");

  /** Stores the answer of a call that succeeded, with a few tries. Never throws. */
  private async complete(scope: string, token: string, answer: Answer, owner?: string) {
    for (let tries = 0; ; tries += 1) {
      try {
        await this.store.complete(scope, token, answer, owner);
        return;
      } catch {
        const wait = COMPLETE_RETRY_MS[tries];
        // the error is not logged: it may quote the statement's values, the scope among them
        if (wait === undefined) {
          this.log.error("the answer of a successful call could not be stored");
          return;
        }
        await sleep(wait);
      }
    }
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();
    const scope = scopeOf(req);
    if (scope === null || !req.operation) return next.handle();
    const op = req.operation;
    // GH-27: a multipart form counts its files too (their sha256), so the same key with another file is KEY_REUSED.
    const content =
      req.uploads === undefined
        ? req.body
        : { fields: req.body, files: req.uploads.map((u) => [u.field, u.sha256]) };
    const fp = fingerprint(`${op.method} ${op.path}`, req.params, req.query, content);

    return defer(async () => {
      const giveUpAt = Date.now() + MAX_WAIT_MS;
      let wait = POLL_MS;
      for (;;) {
        const found = await this.store.begin(scope, fp, SAFE_TO_RUN_AGAIN.has(op.operationId));
        if (found.kind === "lost") throw new ApiError("STATE_CONFLICT", ANSWER_LOST_FIELDS);
        if (found.kind === "conflict") throw new ApiError("KEY_REUSED");
        if (found.kind === "replay") {
          void reply.status(found.answer.status);
          return found.answer.body;
        }
        if (found.kind === "running") {
          // #193: still running after the wait: the #139 "busy" answer, ask again with the same key.
          if (Date.now() > giveUpAt) throw new ApiError("STATE_CONFLICT", BUSY_FIELDS);
          await sleep(wait);
          wait = Math.min(wait * 2, POLL_MAX_MS);
          continue;
        }
        let body: unknown;
        const call = { scope, token: found.token, uncertain: false, open: true };
        // `next.handle()` binds the async context when it is called, so it is called inside `run`.
        const handle = () => lastValueFrom(next.handle(), { defaultValue: undefined });
        try {
          body = await (this.store.durable ? keyedCall.run(call, handle) : handle());
        } catch (error) {
          // no scope in the log, and the handler's error is the one that is answered
          if (call.uncertain) {
            this.log.warn("the outcome of a commit is unknown: the key of the call is kept");
          } else {
            await this.store
              .abort(scope, found.token)
              .catch(() => this.log.warn("the key of a failed call could not be freed"));
          }
          throw error;
        } finally {
          call.open = false;
        }
        // a guest order (#181) is signed in by the handler: its answer then belongs to the new account
        await this.complete(
          scope,
          found.token,
          { status: reply.statusCode, body },
          req.actor?.accountId,
        );
        return body;
      }
    });
  }
}
