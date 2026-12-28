import type { AppOptions } from "../app.module.ts";
import { Keys } from "../auth/crypto.ts";
import { PhoneChecks } from "../auth/phone-check.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import type { Db } from "../db/index.ts";
import type { FileReader } from "../files/file-store.ts";
import { ON_INVALID_INPUT, type InvalidInputHooks } from "../http/tokens.ts";
import { PricingRepo } from "../pricing/pricing.repo.ts";
import { PricingService } from "../pricing/pricing.service.ts";
import type { CallBridge } from "./call-bridge.ts";
import { MaskedCallsController } from "./calls.controller.ts";
import { MaskedCallService } from "./calls.service.ts";
import { OrderChatController } from "./chat.controller.ts";
import { OrderNotesController } from "./notes.controller.ts";
import { OrderNotesService } from "./notes.service.ts";
import { OrderChatService } from "./chat.service.ts";
import { OrderCashReceiptsController } from "./cash-receipts.controller.ts";
import { OrderCashReceiptsService } from "./cash-receipts.service.ts";
import { OrderDriverController } from "./driver-view.controller.ts";
import { OrderDriverService } from "./driver-view.service.ts";
import { GUEST_SESSIONS, guestSessions } from "./guest-sessions.ts";
import { OrdersController } from "./orders.controller.ts";
import { OrdersRepo } from "./orders.repo.ts";
import { OrdersService, RECIPIENT_TOKEN } from "./orders.service.ts";
import { OrderProofsController } from "./proofs.controller.ts";
import { OrderProofsService } from "./proofs.service.ts";
import { OrderRatingsController } from "./ratings.controller.ts";
import { OrderRatingsService } from "./ratings.service.ts";
import { RecurringController } from "./recurring.controller.ts";
import { RecurringRepo } from "./recurring.repo.ts";
import { RecurringService } from "./recurring.service.ts";

/** The order and pricing services of one process, for the order routes and the order import (MER5). */
export function orderServices(deps: {
  db: Db;
  redis: Redis;
  authSecret: string;
  now?: () => Date;
  newTrackingNumber?: () => string;
}): { service: OrdersService; pricing: PricingService } {
  const keys = new Keys(deps.authSecret);
  const limiter = new RateLimiter(deps.redis);
  const pricing = new PricingService({
    store: new PricingRepo(deps.db) as never,
    keys,
    limiter,
    now: deps.now,
  });
  const service = new OrdersService({
    port: new OrdersRepo(deps.db, pricing),
    priceAt: (spec, at, buyer) => pricing.priceAt(spec, at, buyer),
    keys,
    checks: new PhoneChecks(deps.redis, keys, deps.now ? () => deps.now!().getTime() : undefined),
    limiter,
    now: deps.now,
    newTrackingNumber: deps.newTrackingNumber,
  });
  return { service, pricing };
}

/** What GH-22 adds to the HTTP app: the order controller and its service. */
export function ordersOptions(deps: {
  db: Db;
  redis: Redis;
  authSecret: string;
  /** The public web origin of the tracking link in the SMS (Q5). Used by the worker, kept here for the config. */
  webUrl?: string;
  now?: () => Date;
  /** Tests force a collision of the tracking number (R203). */
  newTrackingNumber?: () => string;
  /** #181: the cookie name and the allowed origins (the auth's CSRF options). Absent: no guest order. */
  guest?: { cookieName: string; allowedOrigins: string[] };
  /** SUI-08: the telephony provider of the masked calls; without it they are off. */
  calls?: { bridge: CallBridge; timeoutMs?: number };
  /** SUI-05: the images of the proofs are read from the object store; without it the two proof routes are not mounted. */
  proofs?: { files: FileReader };
}): Pick<AppOptions, "controllers" | "providers"> {
  const { service } = orderServices(deps);
  // CMD-11: the recurring orders of a customer.
  const recurring = new RecurringService({
    repo: new RecurringRepo(deps.db),
    orders: service,
    port: new OrdersRepo(deps.db),
    now: deps.now,
  });
  // T11: the guard refuses a malformed tracking number (400) before the route; this counts it first.
  const hooks: InvalidInputHooks = {
    getTracking: (req) => service.malformedTracking({ ip: req.ip }),
    // SUI-02: a token of the wrong shape is a miss too
    getRecipientLink: (req) => service.malformedRecipientLink({ ip: req.ip }),
    // SUI-06: the same token, the same misses
    getRecipientLinkDriver: (req) => service.malformedRecipientLink({ ip: req.ip }),
    // SUI-03: only a token of the wrong shape is a miss; a body the guard refuses on a well-formed token is not
    updateRecipientLink: async (req) => {
      const token = (req.params as { token?: unknown } | undefined)?.token;
      if (typeof token !== "string" || !RECIPIENT_TOKEN.test(token))
        await service.malformedRecipientLink({ ip: req.ip });
    },
  };
  const proofs = deps.proofs ? new OrderProofsService({ db: deps.db, ...deps.proofs }) : null;
  return {
    controllers: [
      OrdersController,
      OrderRatingsController,
      OrderDriverController,
      OrderCashReceiptsController,
      OrderChatController,
      MaskedCallsController,
      OrderNotesController,
      RecurringController,
      ...(proofs ? [OrderProofsController] : []),
    ],
    providers: [
      ...(proofs ? [{ provide: OrderProofsService, useValue: proofs }] : []),
      { provide: OrdersService, useValue: service },
      { provide: RecurringService, useValue: recurring },
      { provide: OrderRatingsService, useValue: new OrderRatingsService(deps.db, deps.now) },
      {
        provide: OrderDriverService,
        useValue: new OrderDriverService(deps.db, deps.now, !!deps.calls),
      },
      { provide: OrderCashReceiptsService, useValue: new OrderCashReceiptsService(deps.db) },
      { provide: OrderNotesService, useValue: new OrderNotesService(deps.db, deps.now) },
      {
        provide: OrderChatService,
        useValue: new OrderChatService(
          deps.db,
          { limiter: new RateLimiter(deps.redis), keys: new Keys(deps.authSecret) },
          deps.now,
        ),
      },
      {
        provide: MaskedCallService,
        useValue: new MaskedCallService(
          deps.db,
          { limiter: new RateLimiter(deps.redis), keys: new Keys(deps.authSecret) },
          deps.calls?.bridge ?? null,
          deps.now,
          deps.calls?.timeoutMs,
        ),
      },
      { provide: ON_INVALID_INPUT, useValue: hooks },
      ...(deps.guest
        ? [
            {
              provide: GUEST_SESSIONS,
              useValue: guestSessions({
                db: deps.db,
                redis: deps.redis,
                now: deps.now,
                cookieName: deps.guest.cookieName,
              }),
            },
          ]
        : []),
    ],
  };
}
