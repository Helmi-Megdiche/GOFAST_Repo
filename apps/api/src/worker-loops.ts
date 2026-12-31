import { Logger } from "@nestjs/common";
import { AUDIT_SEAL_EVERY_MS, runAuditSeal } from "./audit/seal.ts";
import { runEmailCodes } from "./auth/email-code.ts";
import { runSmsOutbox } from "./auth/outbox-worker.ts";
import type { Redis } from "./auth/redis.ts";
import type { SmsSender } from "./auth/sms.ts";
import { type Db, pgCode } from "./db/index.ts";
import { recordJobError } from "./errors/app-errors.ts";
import type { FileStore } from "./files/file-store.ts";
import {
  PUBLIC_UPLOADS_EVERY_MS,
  PUBLIC_UPLOADS_FIRST_MS,
  type PublicUploadsFigure,
  runPublicUploadsWatch,
} from "./files/upload-watch.ts";
import { CASH_RECONCILE_EVERY_MS, runCashReconcile } from "./cash/cash-reconcile.ts";
import { purgeChatMessages, purgeMaskedCalls } from "./orders/chat-purge.ts";
import { IDEMPOTENCY_PURGE_EVERY_MS, purgeExpiredIdempotency } from "./http/idempotency-purge.ts";
import { POSITION_PURGE_EVERY_MS, purgeOldPositions } from "./driver/position-purge.ts";
import { OFFER_TIMEOUT_EVERY_MS, runOfferTimeouts } from "./dispatch/offer-timeouts.ts";
import { runAutoDispatch } from "./dispatch/auto-dispatch.ts";
import { RECIPIENT_RETURN_EVERY_MS, runRecipientReturns } from "./dispatch/recipient-returns.ts";
import {
  INVOICE_REMINDERS_EVERY_MS,
  INVOICE_REMINDERS_FIRST_MS,
  runInvoiceReminders,
} from "./invoices/invoice-reminders.ts";
import type { TtnClient } from "./invoices/ttn/client.ts";
import type { TeifSigner } from "./invoices/ttn/signer.ts";
import { runTtnOutbox, TTN_EVERY_MS } from "./invoices/ttn/run-ttn.ts";
import { runLiveOutbox } from "./live/outbox-live.ts";
import { runWhatsappPass } from "./notices/run-whatsapp.ts";
import type { WhatsappSender } from "./notices/whatsapp.ts";
import type { EmailSender } from "./mail/sender.ts";
import {
  purgeWebhookDeliveries,
  webhookRunner,
  WEBHOOKS_EVERY_MS,
} from "./merchants/webhooks/run-webhooks.ts";
import type { WebhookSender } from "./merchants/webhooks/sender.ts";
import { purgeTeamInvitations, runTeamInvitationSms } from "./merchants/team-invitation-sms.ts";
import { SHOPIFY_EVERY_MS, type ShopifyRunner } from "./merchants/shopify/worker.ts";
import { runStaffAlerts, STAFF_ALERTS_EVERY_MS } from "./alerts/staff-alerts.ts";
import { PUSH_EVERY_MS, type PushSenders, runPushOutbox } from "./push/run-push.ts";
import {
  CONFIRMATION_ALERT_EVERY_MS,
  runConfirmationAlerts,
} from "./orders/confirmation-alerts.ts";
import { CAMPAIGNS_EVERY_MS, CAMPAIGNS_FIRST_MS, runCampaigns } from "./campaigns/send.ts";
import { runContactReceipts } from "./contact/receipt-email.ts";
import { runOrderEmails } from "./orders/order-email.ts";
import {
  DRIVER_APPLICATION_ERASURE_EVERY_MS,
  PROOF_ERASURE_EVERY_MS,
  PROOF_ERASURE_FIRST_MS,
  runDriverApplicationErasure,
  runProofFileErasure,
} from "./orders/proof-erasure.ts";
import { purgeTestOrders } from "./merchants/partner/test-orders-purge.ts";
import { runRecipientSms } from "./orders/recipient-sms.ts";
import {
  RECURRING_EVERY_MS,
  type RecurringServices,
  runRecurringOrders,
} from "./orders/recurring-orders-job.ts";
import { runRecurringSms } from "./orders/recurring-sms.ts";
import { runWeightSms } from "./dispatch/weight-sms.ts";
import { runPurgeRecipientPositions, runSlotSms } from "./orders/slot-sms.ts";
import { runOrderSms } from "./orders/order-sms.ts";
import { runTrackingSms } from "./orders/tracking-sms.ts";
import { purgeExpiredQuotes, QUOTE_PURGE_EVERY_MS } from "./pricing/quote-purge.ts";
import { runStaffInvitationEmails } from "./users/invitation-email.ts";

const logger = new Logger("worker");

export type WorkerEvery = {
  smsMs: number;
  emailMs: number;
  quotesMs: number;
  idempotencyMs: number;
  cashMs: number;
  positionsMs: number;
  offersMs: number;
  confirmationsMs: number;
  alertsMs: number;
  recipientReturnsMs: number;
  liveMs: number;
  ttnMs: number;
  auditMs: number;
  /** FE-13: the notifications; the constant when left out. */
  pushMs?: number;
  /** CMD-11: the recurring orders; the constant when left out. */
  recurringMs?: number;
  /** XA4: the webhooks; the constant when left out. */
  webhooksMs?: number;
  /** XC8: the Shopify app; the constant when left out. */
  shopifyMs?: number;
  /** CLX8: the daily erasure of the old proof images, and its first pass after a start; the constants when left out. */
  proofFilesMs?: number;
  proofFilesFirstMs?: number;
  driverApplicationsMs?: number;
  /** #497: the figure of the public uploads, and its first pass after a start; the constants when left out. */
  uploadsMs?: number;
  uploadsFirstMs?: number;
  /** FIN-07: the invoice reminders, and their first pass after a start; the constants when left out. */
  remindersMs?: number;
  remindersFirstMs?: number;
  /** BO-18: the campaigns, and their first pass after a start; the constants when left out. */
  campaignsMs?: number;
  campaignsFirstMs?: number;
};
export const WORKER_EVERY: WorkerEvery = {
  smsMs: 2_000,
  emailMs: 5_000,
  quotesMs: QUOTE_PURGE_EVERY_MS,
  idempotencyMs: IDEMPOTENCY_PURGE_EVERY_MS,
  cashMs: CASH_RECONCILE_EVERY_MS,
  positionsMs: POSITION_PURGE_EVERY_MS,
  offersMs: OFFER_TIMEOUT_EVERY_MS,
  confirmationsMs: CONFIRMATION_ALERT_EVERY_MS,
  alertsMs: STAFF_ALERTS_EVERY_MS,
  recipientReturnsMs: RECIPIENT_RETURN_EVERY_MS,
  liveMs: 250,
  ttnMs: TTN_EVERY_MS,
  auditMs: AUDIT_SEAL_EVERY_MS,
  pushMs: PUSH_EVERY_MS,
  webhooksMs: WEBHOOKS_EVERY_MS,
  shopifyMs: SHOPIFY_EVERY_MS,
  recurringMs: RECURRING_EVERY_MS,
  proofFilesMs: PROOF_ERASURE_EVERY_MS,
  proofFilesFirstMs: PROOF_ERASURE_FIRST_MS,
  driverApplicationsMs: DRIVER_APPLICATION_ERASURE_EVERY_MS,
  uploadsMs: PUBLIC_UPLOADS_EVERY_MS,
  uploadsFirstMs: PUBLIC_UPLOADS_FIRST_MS,
  remindersMs: INVOICE_REMINDERS_EVERY_MS,
  remindersFirstMs: INVOICE_REMINDERS_FIRST_MS,
  campaignsMs: CAMPAIGNS_EVERY_MS,
  campaignsFirstMs: CAMPAIGNS_FIRST_MS,
};

export type WorkerLoops = {
  /** Starts no new pass, then resolves when the passes already running have ended. */
  stop(): Promise<void>;
};

/**
 * The jobs of the `worker` process, each on its own interval and never overlapping itself: the SMS
 * outbox of the sign-in codes, the notices (SUI-07: WhatsApp first when it is on, then the tracking, slot, weight and recipient SMS;
 * their own loop, so a slow WhatsApp never holds a sign-in code), the confirmation e-mails of the orders (their own loop: a mail problem never holds an SMS), the receipts of the contact form (FE-06), the purge of the expired quotes, the purge of the expired
 * idempotency keys (the stored answer of an order holds names, phones and addresses: it goes after
 * 24 h, with the scope of the order, R202), and the late cash handovers (R304: one alert per session), the purge of the positions older than 90 days (D9), and the offers of missions nobody answered (R303: expiry, the next driver, the alert after the refusals), the orders that wait too long for their confirmation (R210: one alert for the agents), the alerts of staff (R407: `proofMissing`; the settled ones are closed), and the chain over the new audit entries (R805: the only line a pass logs on success holds the head of the chain). A failed pass is retried by the next one. Its error goes to the
 * error tracker (#32, `errors/app-errors.ts`: no message that could hold a phone), except a busy database (55P03, 40P01) and a lost
 * Redis; and one line with the job and the Postgres code when a database limit
 * stopped it (#139: 55P03 lock not given in time, 57014 statement too long), and the counts of the notices WhatsApp handed back to SMS. The tracking SMS job also handles a database
 * error row by row itself (#188, `runOutboxPass`: a transaction per row, the same line, and one `worker_row_error` line with the row id). The jobs'
 * own code is not here.
 * With the app login (CMD-11), the orders of the recurring orders are made as their customers; stop() ends a pass after the order in
 * progress.
 * With the VAPID keys or the FCM settings, the push notifications leave in their own loop (FE-13, APP-04), with no transaction open while they are sent.
 * With a file store, the images of the proofs older than 12 months are erased (CLX8, D9) once a day, with a first pass a few minutes
 * after the start: a daily interval alone never fires on a worker restarted by every deploy. A pass stopped by stop() ends after the
 * file in progress.
 * With the web address, the SMS and e-mail campaigns (BO-18) leave within the Tunis hours of their job, and stop() ends a pass after the
 * message in progress.
 * With the web address, the reminders of the unpaid invoices (FIN-07) leave by e-mail and SMS, within the Tunis hours of their job; a
 * pass stopped by stop() ends after the message in progress.
 */
export function startWorkerLoops(
  db: Db,
  deps: {
    sender: SmsSender;
    /** SUI-07: given only when WHATSAPP_PROVIDER is not `off`; without it the notices leave by SMS alone (driver left and delivered not at all). */
    whatsapp?: WhatsappSender;
    mailer: EmailSender;
    publicWebUrl?: string;
    /** ADM5: the origin of the back-office; without it the staff invitations wait in the outbox. */
    backofficeUrl?: string;
    redis?: Redis;
    /** CLX8 (D9): the object store of the proof images; without it they are not erased. */
    files?: Pick<FileStore, "delete">;
    /** #497: given the figure of each pass (the worker's `GET /health`). */
    publicUploads?: (figure: PublicUploadsFigure) => void;
    /** FE-13, APP-04: given only when one of the two senders is set up; none, no loop. */
    push?: PushSenders;
    /** CMD-11: given only when the app login is set (APP_DATABASE_URL); without it, no loop. */
    recurring?: RecurringServices;
    /** XA4 (PRO-07): given only when WEBHOOK_SECRET_KEY is set; no key, no loop. */
    webhooks?: { sender: WebhookSender; key: Buffer };
    /** XC8 (PRO-08): given only when the Shopify app and the app login are set; without them, no loop. */
    shopify?: ShopifyRunner;
    /** INV8 (FIN-03): given only when TTN_MODE is not `off`; no TTN, no loop. */
    ttn?: { client: TtnClient; signer: TeifSigner; sendFrom: Date; sellerTaxId: string };
    /** WC8: told the job name and the outcome of each finished pass (the metrics); what it throws is ignored. */
    onPass?: (job: string, ok: boolean) => void;
    /** WC12: told when a pass of a loop begins, so that a pass that never ends shows; what it throws is ignored. */
    onStart?: (job: string) => void;
  },
  every: WorkerEvery = WORKER_EVERY,
): WorkerLoops {
  const handles: NodeJS.Timeout[] = [];
  // The pass in flight of each loop, kept as a promise: stop() waits for it, not only for a flag.
  const inFlight = new Set<Promise<void>>();
  // stop() was called: a long job ends early.
  let stopping = false;
  /** A failed pass is retried by the next one. A database limit has its line (#139); the error tracker hears the rest (#32). */
  const failed = (name: string) => (error: unknown) => {
    const code = pgCode(error);
    if (code === "55P03" || code === "57014")
      logger.warn(JSON.stringify({ event: "worker_db_limit", job: name, code }));
    recordJobError(error, name);
  };
  const report = (name: string, ok: boolean) => {
    try {
      deps.onPass?.(name, ok);
    } catch {
      // a metric is never worth a loop
    }
  };
  const started = (name: string) => {
    try {
      deps.onStart?.(name);
    } catch {
      // a metric is never worth a loop
    }
  };
  /** Reports how `pass` ended; the failure itself is handled by `failed`, so nothing rejects. */
  const reported = (name: string, pass: Promise<unknown>) =>
    pass.then(
      () => report(name, true),
      (error: unknown) => {
        failed(name)(error);
        report(name, false);
      },
    );
  /** `firstMs`: one more pass, that long after the start. */
  const loop = (name: string, ms: number, job: () => Promise<unknown>, firstMs?: number) => {
    let current: Promise<void> | undefined;
    const run = () => {
      if (current) return;
      started(name);
      current = reported(name, job()).finally(() => {
        inFlight.delete(pass);
        current = undefined;
      });
      const pass = current;
      inFlight.add(pass);
    };
    const timers = [setInterval(run, ms)];
    if (firstMs !== undefined) timers.push(setTimeout(run, firstMs));
    for (const timer of timers) {
      // The health server keeps the process alive; a timer must not.
      timer.unref();
      handles.push(timer);
    }
  };

  loop("sms", every.smsMs, () => runSmsOutbox(db, deps.sender));
  // SUI-07: the notices, apart from the sign-in codes. WhatsApp goes first; its failure does not stop the SMS jobs after it.
  const whatsapp = deps.whatsapp;
  const after = whatsapp !== undefined;
  loop("notices", every.smsMs, () =>
    (whatsapp
      ? reported(
          "whatsapp",
          runWhatsappPass(db, whatsapp, deps.publicWebUrl, undefined, undefined, () => stopping),
        )
      : Promise.resolve()
    )
      .then(() =>
        deps.publicWebUrl
          ? runTrackingSms(db, deps.sender, deps.publicWebUrl, undefined, undefined, after)
          : undefined,
      )
      // CMD-06: the sender's confirmation of the order
      .then(() => (deps.publicWebUrl ? runOrderSms(db, deps.sender, deps.publicWebUrl) : undefined))
      // SUI-03 (T12): the sender hears which window the recipient picked
      .then(() => runSlotSms(db, deps.sender, undefined, undefined, after))
      // R208: the sender hears that a parcel weighs more than declared, before the invoice
      .then(() => runWeightSms(db, deps.sender))
      // SUI-04: the recipient hears the failure (with a link to pick a window); the departure and the delivery are closed unsent
      .then(() =>
        deps.publicWebUrl
          ? runRecipientSms(db, deps.sender, deps.publicWebUrl, undefined, undefined, after)
          : undefined,
      )
      // CMD-11: a recurring day with no order, to the person who agreed
      .then(() =>
        deps.publicWebUrl ? runRecurringSms(db, deps.sender, deps.publicWebUrl) : undefined,
      )
      // SEC2 (PRO-01): an invited person hears which company invites them, and where to join it
      .then(() =>
        deps.publicWebUrl ? runTeamInvitationSms(db, deps.sender, deps.publicWebUrl) : undefined,
      ),
  );
  // FE-13: the notifications, in their own loop: a slow push service never holds an SMS.
  if (deps.push) {
    const push = deps.push;
    loop("push", every.pushMs ?? PUSH_EVERY_MS, () => runPushOutbox(db, push));
  }
  // XA4 (PRO-07): the signed webhooks, in their own loop. A pass does not wait for its sends: a slow shop holds nothing else.
  const webhooks = deps.webhooks && webhookRunner(db, deps.webhooks.sender, deps.webhooks.key);
  if (webhooks) loop("webhooks", every.webhooksMs ?? WEBHOOKS_EVERY_MS, () => webhooks.tick());
  // XC8 (PRO-08): the Shopify orders, their hourly look and the statuses back. As the webhooks, a pass does not wait for its calls.
  const shopify = deps.shopify;
  if (shopify)
    loop("shopify", every.shopifyMs ?? SHOPIFY_EVERY_MS, () => shopify.tick(() => stopping));
  // CMD-11: the orders of the recurring orders, 24 h ahead.
  if (deps.recurring) {
    const recurring = deps.recurring;
    loop("recurring_orders", every.recurringMs ?? RECURRING_EVERY_MS, () =>
      runRecurringOrders(db, recurring, undefined, undefined, () => stopping),
    );
  }
  // CLX1 (CMD-06): only with the web address, which the link needs.
  if (deps.publicWebUrl) {
    const url = deps.publicWebUrl;
    loop("email", every.emailMs, () => runOrderEmails(db, deps.mailer, url));
  }
  // FIN-07: the reminders of the unpaid invoices, only with the web address, which the link needs.
  if (deps.publicWebUrl) {
    const webUrl = deps.publicWebUrl;
    loop(
      "invoice_reminders",
      every.remindersMs ?? INVOICE_REMINDERS_EVERY_MS,
      () =>
        runInvoiceReminders(
          db,
          { sms: deps.sender, mailer: deps.mailer, webUrl },
          undefined,
          undefined,
          () => stopping,
        ),
      every.remindersFirstMs ?? INVOICE_REMINDERS_FIRST_MS,
    );
  }
  // BO-18: the campaigns, only with the web address, which the way out of each message needs.
  if (deps.publicWebUrl) {
    const webUrl = deps.publicWebUrl;
    loop(
      "campaigns",
      every.campaignsMs ?? CAMPAIGNS_EVERY_MS,
      () =>
        runCampaigns(
          db,
          { sms: deps.sender, mailer: deps.mailer, webUrl },
          undefined,
          undefined,
          () => stopping,
        ),
      every.campaignsFirstMs ?? CAMPAIGNS_FIRST_MS,
    );
  }
  // #213: the codes that prove an e-mail; no link in them, so no web address is needed.
  loop("email_code", every.emailMs, () => runEmailCodes(db, deps.mailer));
  // FE-06: the receipts of the contact form; no link in them, so no web address is needed.
  loop("contact_receipt", every.emailMs, () => runContactReceipts(db, deps.mailer));
  // ADM5: the staff invitations, only with the back-office address, which the link needs.
  if (deps.backofficeUrl) {
    const url = deps.backofficeUrl;
    loop("staff_invitation", every.emailMs, () => runStaffInvitationEmails(db, deps.mailer, url));
  }
  loop("quotes", every.quotesMs, () => purgeExpiredQuotes(db));
  loop("idempotency", every.idempotencyMs, () => purgeExpiredIdempotency(db));
  // SEC2 (PRO-01): the team invitations past their date, with the name and the phone they hold.
  loop("team_invitations", every.idempotencyMs, () => purgeTeamInvitations(db));
  // XA3 (PRO-07): the old test orders of the partner API, at the same pace.
  loop("test_orders", every.idempotencyMs, () => purgeTestOrders(db));
  // XA4 (PRO-07): the old sent and dropped webhook events, at the same pace.
  loop("webhook_purge", every.idempotencyMs, () => purgeWebhookDeliveries(db));
  // GH-234 (R304): a handover past its time raises one alert for logistics.
  loop("cash", every.cashMs, () => runCashReconcile(db));
  // D9 (GH-293): a position older than 90 days is deleted (personal data).
  // SUI-03 (R406): the position a recipient shared is erased when the link stops working (same loop: a minute-level delay is enough, and the
  // driver's read already hides it).
  // ESP-07: the chat messages older than 30 days are deleted (the reads already give nothing older). A failure of one job does not stop the others.
  loop("positions", every.positionsMs, async () => {
    let failed: unknown;
    for (const run of [
      purgeOldPositions,
      runPurgeRecipientPositions,
      purgeChatMessages,
      purgeMaskedCalls,
    ]) {
      try {
        await run(db);
      } catch (error) {
        failed ??= error;
      }
    }
    if (failed) throw failed;
  });
  // GH-296 (R303): an offer nobody answered expires and goes to the next driver; one alert after the refusals of an order.
  // #298: the orders skipped by their savepoint are counted in one line (the job and the count, no personal data).
  // BO-15: then the first offers of automatic dispatch; a failure of one job does not stop the other. Both work one order per transaction:
  // a pass over many orders can take seconds, and the loop starts no second pass while one runs.
  loop("offers", every.offersMs, async () => {
    const jobs = [
      ["offers", runOfferTimeouts],
      ["autoDispatch", runAutoDispatch],
    ] as const;
    let failed: unknown;
    for (const [job, run] of jobs) {
      try {
        const { skipped } = await run(db);
        if (skipped)
          logger.warn(JSON.stringify({ event: "worker_rows_skipped", job, count: skipped }));
      } catch (error) {
        failed ??= error;
      }
    }
    if (failed) throw failed;
  });

  // BOR4 (R210): an order that waits too long in `received` alerts the agents, sooner for Express.
  loop("confirmations", every.confirmationsMs, async () => {
    const { skipped } = await runConfirmationAlerts(db);
    if (skipped)
      logger.warn(
        JSON.stringify({ event: "worker_rows_skipped", job: "confirmations", count: skipped }),
      );
  });

  // RA7 (R407, BO-01): raises `proofMissing` and closes the alerts of staff whose subject is settled.
  loop("alerts", every.alertsMs, async () => {
    const { skipped } = await runStaffAlerts(db);
    if (skipped)
      logger.warn(JSON.stringify({ event: "worker_rows_skipped", job: "alerts", count: skipped }));
  });

  // SUI-04 (R503): a failed parcel the recipient did not answer for within the order's answer time (no chosen window, a try left) goes back.
  loop("recipient_returns", every.recipientReturnsMs, () => runRecipientReturns(db));

  // ADM1 (R805): the new audit entries are linked into the chain.
  loop("audit", every.auditMs, () => runAuditSeal(db));

  // #497: what the public has put in the store; a warning from 80 % of a ceiling.
  loop(
    "public_uploads",
    every.uploadsMs ?? PUBLIC_UPLOADS_EVERY_MS,
    async () => {
      const figure = await runPublicUploadsWatch(db);
      deps.publicUploads?.(figure);
    },
    every.uploadsFirstMs ?? PUBLIC_UPLOADS_FIRST_MS,
  );

  // CLX8 (D9): the images of the proofs older than 12 months.
  if (deps.files) {
    const files = deps.files;
    loop(
      "proof_files",
      every.proofFilesMs ?? PROOF_ERASURE_EVERY_MS,
      () => runProofFileErasure(db, files, () => stopping),
      every.proofFilesFirstMs ?? PROOF_ERASURE_FIRST_MS,
    );
    // SEC8 (FE-05): the applications never sent, more often than the daily pass.
    loop(
      "driver_applications",
      every.driverApplicationsMs ?? DRIVER_APPLICATION_ERASURE_EVERY_MS,
      () => runDriverApplicationErasure(db, files, () => stopping),
    );
  }

  // LIVE1: the live events of the outbox go to Redis for the `ws` process (no Redis: no loop, the worker logs one line at start).
  if (deps.redis) {
    const redis = deps.redis;
    loop("live", every.liveMs, () => runLiveOutbox(db, redis));
  }

  // INV8 (FIN-03, R604): the invoices wait in the outbox and go to TTN; when it is down they wait and the accountant is alerted.
  if (deps.ttn) {
    const { client, signer, sendFrom, sellerTaxId } = deps.ttn;
    loop("ttn", every.ttnMs, () => runTtnOutbox(db, client, signer, { sendFrom, sellerTaxId }));
  }

  return {
    async stop() {
      stopping = true;
      for (const h of handles) clearInterval(h);
      await Promise.all([...inFlight]);
      // no pass runs any more, so no new send starts
      await webhooks?.idle();
      shopify?.end();
      await shopify?.idle();
    },
  };
}
