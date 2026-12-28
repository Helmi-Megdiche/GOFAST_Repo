import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_SAMPLES } from "./api-doc-samples";

/** PRO-07 EX13: the Node.js and PHP samples of the documentation are run as printed. */

const SECRET_BYTES = randomBytes(32);
const SECRET = `whsec_${SECRET_BYTES.toString("base64")}`;
const BODY =
  '{"type":"order.status_changed","data":{"tracking_number":"TEST-1","status":"received"}}';

const BAD_SECRETS: [string, string | undefined][] = [
  ["missing", undefined],
  ["empty", ""],
  ["without its prefix", SECRET_BYTES.toString("base64")],
  ["with nothing after the prefix", "whsec_"],
  ["not base64", `whsec_${"!".repeat(43)}=`],
  ["too short", `whsec_${randomBytes(16).toString("base64")}`],
  ["too long", `whsec_${randomBytes(33).toString("base64")}`],
];

const now = () => Math.floor(Date.now() / 1000);

/** The signature as the contract says it, written apart from the samples. */
function signed(body: string, at = now(), id = "msg-1", key: Buffer = SECRET_BYTES) {
  const mac = createHmac("sha256", key).update(`${id}.${at}.${body}`).digest("base64");
  return { "webhook-id": id, "webhook-timestamp": String(at), "webhook-signature": `v1,${mac}` };
}

type Handler = (request: unknown, response: unknown) => void;

/** Runs the Node.js sample with a fake server and a database that writes down what happens. */
function receiver(secret: string | undefined = SECRET) {
  let handler: Handler | undefined;
  const logged: string[] = [];
  const steps: string[] = [];
  let failing = false;
  class Database extends Map<string, unknown> {
    override set(id: string, event: unknown) {
      if (failing) throw new Error("database down");
      steps.push(`save ${id}`);
      return super.set(id, event);
    }
  }
  const real = createRequire(import.meta.url);
  const fakeRequire = (name: string) =>
    name === "node:http"
      ? {
          createServer: (given: Handler) => {
            handler = given;
            return { listen: () => {} };
          },
        }
      : real(name);
  new Function("require", "process", "console", "Map", API_SAMPLES.verifyNode)(
    fakeRequire,
    { env: secret === undefined ? {} : { APEX_DELIVERY_WEBHOOK_SECRET: secret } },
    { log: (...parts: unknown[]) => logged.push(parts.join(" ")) },
    Database,
  );
  return {
    logged,
    steps,
    breakDatabase: (broken: boolean) => (failing = broken),
    post(headers: Record<string, string>, body: string) {
      const on: Record<string, (chunk?: Buffer) => void> = {};
      let status = 0;
      handler!(
        { headers, on: (event: string, call: (chunk?: Buffer) => void) => (on[event] = call) },
        {
          writeHead(code: number) {
            status = code;
            steps.push(`answer ${code}`);
            return this;
          },
          end() {},
        },
      );
      on.data!(Buffer.from(body));
      on.end!();
      return status;
    },
  };
}

describe("webhook Node.js sample", () => {
  it.each(BAD_SECRETS)("PRO-07 EX13: it refuses to start with a secret %s", (_, secret) => {
    // `receiver(undefined)` would take the default.
    expect(() => receiver(secret ?? null!)).toThrow("APEX_DELIVERY_WEBHOOK_SECRET");
  });

  it("PRO-07 EX13: a good signature is saved before the answer, and handled once", () => {
    const server = receiver();
    expect(server.post(signed(BODY), BODY)).toBe(200);
    expect(server.post(signed(BODY), BODY)).toBe(200);
    expect(server.steps).toEqual(["save msg-1", "answer 200", "answer 200"]);
    expect(server.logged).toEqual(["order.status_changed TEST-1"]);
  });

  it("PRO-07 EX13: a message that could not be saved is not answered, and comes again", () => {
    const server = receiver();
    server.breakDatabase(true);
    expect(() => server.post(signed(BODY), BODY)).toThrow("database down");
    expect(server.steps).toEqual([]);
    server.breakDatabase(false);
    expect(server.post(signed(BODY), BODY)).toBe(200);
    expect(server.logged).toEqual(["order.status_changed TEST-1"]);
  });

  it("PRO-07 EX13: one good signature among several is enough", () => {
    const headers = signed(BODY);
    headers["webhook-signature"] = `v1,b2xk ${headers["webhook-signature"]}`;
    expect(receiver().post(headers, BODY)).toBe(200);
  });

  it("PRO-07 EX13: a changed body, an old or future timestamp and a missing header are refused", () => {
    const server = receiver();
    expect(server.post(signed(BODY), BODY.replace("received", "delivered"))).toBe(400);
    expect(server.post(signed(BODY, now() - 301), BODY)).toBe(400);
    expect(server.post(signed(BODY, now() + 400), BODY)).toBe(400);
    expect(server.post({ ...signed(BODY), "webhook-signature": "" }, BODY)).toBe(400);
    expect(server.logged).toEqual([]);
  });

  it("PRO-07 EX13: a body above 100 kB is refused", () => {
    const server = receiver();
    const big = JSON.stringify({ data: { tracking_number: "x".repeat(100_000) } });
    expect(server.post(signed(big), big)).toBe(413);
    expect(server.steps).toEqual(["answer 413"]);
  });
});

const hasPhp = spawnSync("php", ["-v"]).status === 0;
const phpName = hasPhp
  ? "webhook PHP sample"
  : "webhook PHP sample (SKIPPED: php is not on this machine)";

const freePort = () =>
  new Promise<number>((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });

describe.skipIf(!hasPhp)(phpName, () => {
  const running: ChildProcess[] = [];
  const folders: string[] = [];
  afterAll(() => {
    for (const child of running) child.kill();
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  });

  /** Serves the sample with PHP's own web server; its events folder is beside the served one. */
  async function serve(secret: string | undefined) {
    const root = mkdtempSync(path.join(tmpdir(), "gofast-php-"));
    folders.push(root);
    const site = path.join(root, "public");
    mkdirSync(site);
    writeFileSync(path.join(site, "gofast.php"), API_SAMPLES.verifyPhp);
    const port = await freePort();
    const env: NodeJS.ProcessEnv = { ...process.env, APEX_DELIVERY_WEBHOOK_SECRET: secret };
    if (secret === undefined) delete env.APEX_DELIVERY_WEBHOOK_SECRET;
    running.push(
      spawn("php", ["-S", `127.0.0.1:${port}`, "gofast.php"], { cwd: site, env, stdio: "ignore" }),
    );
    const url = `http://127.0.0.1:${port}/`;
    for (let tries = 0; ; tries++) {
      try {
        await fetch(url);
        break;
      } catch (error) {
        if (tries > 100) throw error;
        await new Promise((done) => setTimeout(done, 50));
      }
    }
    const events = path.join(root, "livraison-events");
    return {
      saved: () => (existsSync(events) ? readdirSync(events).length : 0),
      post: async (headers: Record<string, string>, body: string) =>
        (await fetch(url, { method: "POST", headers, body })).status,
    };
  }

  let server: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    server = await serve(SECRET);
  });

  it.each(BAD_SECRETS)(
    "PRO-07 EX13: with a secret %s it answers 500 and saves nothing",
    async (_, secret) => {
      const broken = await serve(secret);
      expect(await broken.post(signed(BODY), BODY)).toBe(500);
      // Signed with the empty key: what a forger can compute.
      expect(await broken.post(signed(BODY, now(), "msg-2", Buffer.alloc(0)), BODY)).toBe(500);
      expect(broken.saved()).toBe(0);
    },
  );

  it("PRO-07 EX13: a changed body and an old timestamp are refused", async () => {
    expect(await server.post(signed(BODY), BODY.replace("received", "delivered"))).toBe(400);
    expect(await server.post(signed(BODY, now() - 301), BODY)).toBe(400);
    expect(server.saved()).toBe(0);
  });

  it("PRO-07: a body over 100000 bytes is refused, one of exactly that size is not", async () => {
    const big = "x".repeat(100_001);
    expect(await server.post(signed(big), big)).toBe(413);
    // read whole: its signature is checked, and this one is wrong
    expect(await server.post(signed(BODY), "x".repeat(100_000))).toBe(400);
    expect(server.saved()).toBe(0);
  });

  it("PRO-07 EX13: a good signature is saved and answered 200, once", async () => {
    expect(await server.post(signed(BODY), BODY)).toBe(200);
    expect(await server.post(signed(BODY), BODY)).toBe(200);
    expect(server.saved()).toBe(1);
  });
});
