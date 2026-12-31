import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { createRedis } from "./auth/redis.ts";
import { AllowedSmsSender, FakeSmsSender } from "./auth/sms.ts";
import { TextbeeSmsSender } from "./auth/textbee.ts";
import { FakeWhatsappSender } from "./notices/whatsapp.ts";
import {
  loadConfig,
  requireBackofficeUrl,
  requireEmail,
  requireFcm,
  requireSms,
  requireVapid,
} from "./config.ts";
import { Db } from "./db/index.ts";
import { startErrorLog } from "./errors/app-errors.ts";
import { S3FileStore } from "./files/file-store.ts";
import type { PublicUploadsFigure } from "./files/upload-watch.ts";
import { serveHealth } from "./health-server.ts";
import { CappedEmailSender } from "./mail/capped.ts";
import { providerSender } from "./mail/provider-sender.ts";
import { FakeEmailSender } from "./mail/sender.ts";
import {
  createRegistry,
  dbPoolGauge,
  serveMetrics,
  smsDayGauge,
  workerJobMetrics,
} from "./metrics/metrics.ts";
import { HttpsWebhookSender } from "./merchants/webhooks/sender.ts";
import { workerShutdownSteps } from "./lifecycle.ts";
import { onShutdown } from "./shutdown.ts";
import { CappedSmsSender } from "./sms-cap/capped-sms.ts";
import { FakeTtn } from "./invoices/ttn/fake-ttn.ts";
import { FcmSender } from "./push/fcm.ts";
import { WebPushSender } from "./push/sender.ts";
import { UnsignedSigner } from "./invoices/ttn/signer.ts";
import { recurringServices } from "./orders/recurring-orders-job.ts";
import { orderServices } from "./orders/wiring.ts";
import { ShopifyClient } from "./merchants/shopify/client.ts";
import { type ShopifyRunner, shopifyRunner } from "./merchants/shopify/worker.ts";
import { partnerOrdersService } from "./merchants/wiring.ts";
import { startWorkerLoops } from "./worker-loops.ts";

// The `worker` process: sends the SMS and the order e-mails of the outbox and purges the expired quotes and idempotency keys (login `fastgo_worker`).
// Other jobs (queues) arrive with their PRs. On SIGTERM it starts no new pass, lets the passes in flight end, closes its
// health port, then the database, and exits.
// #32: first, so that a crash while starting is written too.
startErrorLog("worker");
const config = loadConfig();
if (!config.databaseUrl) throw new Error("Missing environment: DATABASE_URL");
const db = new Db(config.databaseUrl, undefined, undefined, undefined, config.dbWorkerTimeouts);
// LIVE1: with a Redis, the live events of the outbox are published to it for the `ws` process.
const redis = config.redisUrl ? createRedis(config.redisUrl) : undefined;
if (!redis) new Logger("worker").warn("REDIS_URL not set: the live loop is off");
// CLX8 (D9): the object store of the proof images the worker erases after 12 months.
const { endpoint, bucket, accessKey, secretKey, region } = config.s3;
const files =
  endpoint && bucket && accessKey && secretKey
    ? new S3FileStore({ endpoint, bucket, accessKey, secretKey, region })
    : undefined;
if (!files)
  new Logger("worker").warn("S3_* not set: the images of old proofs of delivery are not erased");
// CLX4: Brevo or Resend behind the daily limit, one instance for every kind of e-mail; else the fake sender.
const email = requireEmail(config);
const mailer = email
  ? new CappedEmailSender(db, providerSender(email), { dailyLimit: email.dailyLimit })
  : new FakeEmailSender();
// #733: the SMS of every loop are counted against the day's ceiling. SMS_PROVIDER=textbee (tests): the listed phones only, through one
// Android phone; the others go to a fake sender, uncounted.
const textbee = requireSms(config);
const capped = new CappedSmsSender(
  db,
  textbee ? new TextbeeSmsSender(textbee.apiKey) : new FakeSmsSender(),
  { dailyLimit: config.smsDailyLimit },
);
const sms = textbee ? new AllowedSmsSender(capped, textbee.allowedPhones) : capped;
// FE-13: web push, when the three VAPID values are set. APP-04: the Android app, when the three FCM values are.
const vapid = requireVapid(config);
const fcm = requireFcm(config);
const push = {
  web: vapid ? new WebPushSender(vapid) : undefined,
  app: fcm ? new FcmSender(fcm) : undefined,
};
// XA4 (PRO-07): the signed webhooks, when the key that opens their secrets is set.
const webhooks = config.webhookSecretKey
  ? { sender: new HttpsWebhookSender(), key: config.webhookSecretKey }
  : undefined;
if (!webhooks) new Logger("worker").warn("WEBHOOK_SECRET_KEY not set: no webhook is sent");
// #497: the last figure of the public uploads, absent until the first pass.
let publicUploads: PublicUploadsFigure | undefined;
// CMD-11: the recurring orders are made AS the customer: a second pool on the app login, with AUTH_SECRET and Redis.
const appDb =
  config.appDatabaseUrl && config.authSecret && redis
    ? new Db(config.appDatabaseUrl, 3, undefined, undefined, config.dbTimeouts)
    : undefined;
const recurring =
  appDb && redis && config.authSecret
    ? recurringServices({ db: appDb, redis, authSecret: config.authSecret })
    : undefined;
if (!recurring)
  new Logger("worker").warn(
    "APP_DATABASE_URL, AUTH_SECRET or REDIS_URL not set: no recurring order is made",
  );
// XC8 (PRO-08): the Shopify app. Its deliveries are made as the company, on the app login like the recurring orders.
let shopify: ShopifyRunner | undefined;
if (config.shopify && appDb && redis && config.authSecret) {
  const { service, pricing } = orderServices({ db: appDb, redis, authSecret: config.authSecret });
  shopify = shopifyRunner({
    worker: db,
    app: appDb,
    partner: partnerOrdersService({
      db: appDb,
      orders: service,
      pricing,
      webUrl: config.publicWebUrl,
    }),
    client: new ShopifyClient(config.shopify),
    webUrl: config.publicWebUrl,
  });
} else
  new Logger("worker").warn(
    "SHOPIFY_*, APP_DATABASE_URL, AUTH_SECRET or REDIS_URL not set: the Shopify app sends nothing",
  );
const health = serveHealth("worker", config.workerPort, config.host, () => publicUploads);
// WC8: off without METRICS_PORT. The pool is the worker's main one.
const registry = config.metricsPort === undefined ? undefined : createRegistry();
if (registry) {
  dbPoolGauge(registry, () => db.poolStats());
  smsDayGauge(registry, () => capped.used());
}
const metrics = registry && serveMetrics("worker", config.metricsPort!, config.host, registry);
const loops = startWorkerLoops(db, {
  ...(registry ? workerJobMetrics(registry) : {}),
  sender: sms,
  // SUI-07: only the `fake` WhatsApp exists; `off` sends the notices by SMS alone (driver left and delivered not at all).
  whatsapp: config.whatsappProvider === "fake" ? new FakeWhatsappSender() : undefined,
  mailer,
  publicWebUrl: config.publicWebUrl,
  backofficeUrl: requireBackofficeUrl(config),
  redis,
  files,
  push: push.web || push.app ? push : undefined,
  webhooks,
  recurring,
  shopify,
  publicUploads: (figure) => {
    publicUploads = figure;
  },
  // INV8: only the `fake` TTN exists; mode `off` starts no loop (config.ts guarantees the two values when it is not off).
  ...(config.ttn.mode === "fake" && config.ttn.sendFrom && config.ttn.sellerTaxId
    ? {
        ttn: {
          client: new FakeTtn(),
          signer: new UnsignedSigner(),
          sendFrom: config.ttn.sendFrom,
          sellerTaxId: config.ttn.sellerTaxId,
        },
      }
    : {}),
});
onShutdown(
  "worker",
  workerShutdownSteps({
    loops,
    health,
    db,
    appDb,
    ...(redis ? { redis } : {}),
    ...(metrics ? { metrics } : {}),
  }),
);
