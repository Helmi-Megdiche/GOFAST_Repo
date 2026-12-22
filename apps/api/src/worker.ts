import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { createRedis } from "./auth/redis.ts";
import { FakeSmsSender } from "./auth/sms.ts";
import { loadConfig, requireBackofficeUrl } from "./config.ts";
import { Db } from "./db/index.ts";
import { serveHealth } from "./health-server.ts";
import { FakeEmailSender } from "./mail/sender.ts";
import { workerShutdownSteps } from "./lifecycle.ts";
import { onShutdown } from "./shutdown.ts";
import { FakeTtn } from "./invoices/ttn/fake-ttn.ts";
import { UnsignedSigner } from "./invoices/ttn/signer.ts";
import { startWorkerLoops } from "./worker-loops.ts";

// The `worker` process: sends the SMS and the order e-mails of the outbox and purges the expired quotes and idempotency keys (login `fastgo_worker`).
// Other jobs (queues) arrive with their PRs. On SIGTERM it starts no new pass, lets the passes in flight end, closes its
// health port, then the database, and exits.
const config = loadConfig();
if (!config.databaseUrl) throw new Error("Missing environment: DATABASE_URL");
const db = new Db(config.databaseUrl, undefined, undefined, undefined, config.dbWorkerTimeouts);
// LIVE1: with a Redis, the live events of the outbox are published to it for the `ws` process.
const redis = config.redisUrl ? createRedis(config.redisUrl) : undefined;
if (!redis) new Logger("worker").warn("REDIS_URL not set: the live loop is off");
const health = serveHealth("worker", config.workerPort, config.host);
const loops = startWorkerLoops(db, {
  sender: new FakeSmsSender(),
  mailer: new FakeEmailSender(),
  publicWebUrl: config.publicWebUrl,
  backofficeUrl: requireBackofficeUrl(config),
  redis,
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
onShutdown("worker", workerShutdownSteps({ loops, health, db, ...(redis ? { redis } : {}) }));
