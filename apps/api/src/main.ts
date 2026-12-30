import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { addressSearchOptions } from "./address-search/wiring.ts";
import { createApp } from "./app.ts";
import { JoseGoogleVerifier } from "./auth/google.ts";
import { bootAuth } from "./auth/wiring.ts";
import { createRedis } from "./auth/redis.ts";
import { claimsOptions } from "./claims/wiring.ts";
import { campaignsOptions } from "./campaigns/wiring.ts";
import { alertsOptions } from "./alerts/wiring.ts";
import { auditOptions } from "./audit/wiring.ts";
import { dashboardOptions } from "./dashboard/wiring.ts";
import { contactOptions } from "./contact/wiring.ts";
import { startErrorLog } from "./errors/app-errors.ts";
import { clientErrorsOptions } from "./errors/wiring.ts";
import { S3FileStore } from "./files/file-store.ts";
import { cashOptions } from "./cash/wiring.ts";
import { invoicesOptions } from "./invoices/wiring.ts";
import { paymentsOptions } from "./payments/wiring.ts";
import { bankOptions } from "./bank/wiring.ts";
import { refundsOptions } from "./refunds/wiring.ts";
import { accountingOptions } from "./accounting/wiring.ts";
import { reportsOptions } from "./reports/wiring.ts";
import { merchantsOptions } from "./merchants/wiring.ts";
import { ClamdScanner } from "./files/scan.ts";
import { dispatchOptions } from "./dispatch/wiring.ts";
import { documentsOptions } from "./documents/wiring.ts";
import { fleetOptions } from "./fleet/wiring.ts";
import { customersOptions } from "./customers/wiring.ts";
import { driverApplicationsOptions } from "./driver-applications/wiring.ts";
import { refuseStagingSwitch, StagingService } from "./driver/staging.controller.ts";
import { driverOptions } from "./driver/wiring.ts";
import { meOptions } from "./me/wiring.ts";
import { FakeCallBridge } from "./orders/call-bridge.ts";
import { ordersOptions } from "./orders/wiring.ts";
import { mergeOptions, pricingOptions } from "./pricing/wiring.ts";
import { loadConfig, requireBackends, requireContact, requireScanner } from "./config.ts";
import { Db } from "./db/index.ts";
import { DbIdempotencyStore } from "./http/idempotency-db.ts";
import { compileValidators, loadOperations } from "./http/spec.ts";
import { apiShutdownSteps } from "./lifecycle.ts";
import { pushOptions } from "./push/wiring.ts";
import { onShutdown } from "./shutdown.ts";
import { createRegistry, dbPoolGauge, httpDurationHook, serveMetrics } from "./metrics/metrics.ts";
import { usersOptions } from "./users/wiring.ts";
import { zonesOptions } from "./zones/wiring.ts";
import { vehiclesOptions } from "./vehicles/wiring.ts";
import { staffFilesOptions } from "./staff-files/wiring.ts";

// #32: first, so that a crash while starting is written too.
startErrorLog("api");
const config = loadConfig();
const { databaseUrl, redisUrl, authSecret, totpKey } = requireBackends(config);
const { altchaHmacKey, s3 } = requireContact(config);
const clamd = requireScanner(config);
const db = new Db(databaseUrl, undefined, undefined, undefined, config.dbTimeouts);
// GH-736: before anything is served.
await refuseStagingSwitch(config.nodeEnv, new StagingService(db));
const redis = createRedis(redisUrl);
// GH-212: the Google sign-in is on only when GOOGLE_CLIENT_ID is set (else its route answers 503).
const google =
  config.googleClientIds.length > 0 ? new JoseGoogleVerifier(config.googleClientIds) : undefined;
const auth = await bootAuth(config, { db, redis, authSecret, totpKey, google });
const pricing = pricingOptions({
  db,
  redis,
  authSecret,
  limitPerMinute: config.pricingLimitPerMinute,
});
// CMD-02: the address search; off without ADDRESS_SEARCH_URL.
const addressSearch = addressSearchOptions({ db, redis, authSecret, url: config.addressSearchUrl });
const me = meOptions({ db, redis });
// FE-13: web push. The api holds the public key only; without one it is off. APP-04: the app's push is on with the FCM settings.
const push = pushOptions({
  db,
  publicKey: config.vapid.publicKey,
  app: config.fcm.projectId !== undefined,
});
// GH-27: the contact form; its files go to the S3-compatible store (SeaweedFS in infra/compose). The bucket is made at boot if
// missing (review B1); a store that is down does not stop the api: uploads answer 503 until it is back.
const files = new S3FileStore(s3);
await files
  .ensureBucket()
  .then((r) => r === "created" && console.log(`s3: bucket ${s3.bucket} created`))
  .catch(() =>
    console.error(
      `s3: bucket ${s3.bucket} not reachable at boot (contact uploads answer 503 until it is)`,
    ),
  );
// ESP-06 GH-413: the claims; their attachments are scanned by clamd and kept in the same store.
const scanner = new ClamdScanner(clamd);
const claims = claimsOptions({ db, redis, attachments: { files, scanner } });
const contact = contactOptions({ db, redis, authSecret, altchaHmacKey, files });
// GH-22: the orders; SUI-05 reads the images of the proofs from the same store.
// SUI-08: masked calls; only the fake provider exists, and production refuses it (config).
const callBridge = config.callProvider === "fake" ? new FakeCallBridge() : undefined;
const orders = ordersOptions({
  db,
  redis,
  authSecret,
  guest: auth.csrf,
  proofs: { files },
  ...(callBridge ? { calls: { bridge: callBridge } } : {}),
});
const dispatch = dispatchOptions({ db, authSecret });
// GH-221 (P2a): the customer lookup of the phone order.
const customers = customersOptions({ db, redis, authSecret });
const dashboard = dashboardOptions({ db });
// RA7 (BO-01): the kept list of the alerts of staff.
const alerts = alertsOptions({ db });
// ADM1 (R805, DR35): the audit log, read only.
const audit = auditOptions({ db });
// GH-234 (C3): the cash sessions (FIN-06).
const cash = cashOptions({ db });
// INV1: the invoices (FIN-01), made by the database when an order ends.
const invoices = invoicesOptions({ db });
// INV3: the offline payments of the accountant (FIN-05, R608).
// INV4: the traced refund of an issued credit note (R606, R608).
const refunds = refundsOptions({ db });
// INV6: the accountant export, one CSV per kind and period (FIN-09).
const accounting = accountingOptions({ db });
// BOR9 (BO-17, DR32): the orders report.
const reports = reportsOptions({ db });
// INV5: the proof of a payment is scanned by clamd and stored like the failure photo.
const payments = paymentsOptions({ db, proofs: { files, scanner } });
const bank = bankOptions({ db });
// MER1: the contracts of the merchants (R104). MER5: the order import (PRO-02). MER6: the team and the pickup points.
const merchants = merchantsOptions({
  db,
  redis,
  imports: { redis, authSecret },
  webUrl: config.publicWebUrl,
  webhookSecretKey: config.webhookSecretKey,
  shopify: config.shopify,
});
// GH-205 DA1: the driver sign-in (phone and PIN) and the phones.
// GH-230: the failure photo of a driver is scanned by clamd (#216) before it is stored.
const drivers = driverOptions({
  db,
  redis,
  authSecret,
  photos: { files, scanner },
  callsOn: callBridge !== undefined,
});
// GH-62 (BO-11, FE-05): the public driver applications and their review.
const driverApplications = driverApplicationsOptions({
  db,
  redis,
  authSecret,
  altchaHmacKey,
  files,
  scanner,
});
// GES-02 (A28): the documents library, over the invoices, the proofs, the driver applications and its own uploads.
const documents = documentsOptions({ db, files, scanner });
// ADM6: the zones admin (BO-13, DR18).
const zones = zonesOptions({ db });
// GES-03: the vehicles and their papers (A27).
const vehicles = vehiclesOptions({ db });
// GES-06: HR files, leave and clocking (A26).
const staffFiles = staffFilesOptions({ db });
// GES-07: mileage, maintenance, equipment and expenses of the fleet (A27).
const fleet = fleetOptions({ db });
// ADM5: the staff accounts, their roles and the invitation.
const staff = usersOptions({ db, redis, authSecret, totpKey });
// BO-18: the campaigns and the public way out of a message.
const campaigns = campaignsOptions({
  db,
  redis,
  authSecret,
  emailDailyLimit: config.email.dailyLimit,
});
const merged = mergeOptions(
  auth,
  pricing,
  addressSearch,
  orders,
  me,
  push,
  claims,
  dispatch,
  cash,
  invoices,
  payments,
  bank,
  refunds,
  accounting,
  reports,
  merchants,
  alerts,
  audit,
  zones,
  vehicles,
  staffFiles,
  fleet,
  drivers,
  driverApplications,
  documents,
  contact,
  customers,
  dashboard,
  staff,
  campaigns,
  clientErrorsOptions({ redis, authSecret }),
);
// R202: the answer of a keyed request is kept in the database, shared by every API process, and purged by the worker after 24 h.
const idempotency = new DbIdempotencyStore(db);
compileValidators(loadOperations());
// WC8: off without METRICS_PORT, and then nothing is registered.
const registry = config.metricsPort === undefined ? undefined : createRegistry();
if (registry) dbPoolGauge(registry, () => db.poolStats());
let metrics: ReturnType<typeof serveMetrics> | undefined;
const app = await createApp(config, {
  ...auth,
  ...(registry ? { httpMetrics: httpDurationHook(registry) } : {}),
  controllers: merged.controllers,
  providers: merged.providers,
  idempotency,
});
// SIGTERM and SIGINT: stop listening, let the requests in flight finish, then redis and the database (one owner of the signals).
onShutdown(
  "api",
  apiShutdownSteps({ app, redis, db, metrics: { close: async () => metrics?.close() } }),
);
await app.listen(config.port, config.host);
new Logger("api").log(`listening on ${config.host}:${config.port}`);
// After the api's own port: if the two are the same by mistake, the metrics lose, not the api.
if (registry) metrics = serveMetrics("api", config.metricsPort!, config.host, registry);
