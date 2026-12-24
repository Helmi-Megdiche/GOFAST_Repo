import { createHmac, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { API_SAMPLES } from "./api-doc-samples";

/** PRO-07 EX13: the Node.js sample of the documentation is run as printed, with a fake server. */

const SECRET_BYTES = randomBytes(32);
const SECRET = `whsec_${SECRET_BYTES.toString("base64")}`;
const BODY =
  '{"type":"order.status_changed","data":{"tracking_number":"TEST-1","status":"received"}}';

type Handler = (request: unknown, response: unknown) => void;

/** Runs the sample and gives a way to post one message to the server it starts. */
function receiver() {
  let handler: Handler | undefined;
  const logged: string[] = [];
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
  new Function("require", "process", "console", API_SAMPLES.verifyNode)(
    fakeRequire,
    { env: { GOFAST_WEBHOOK_SECRET: SECRET } },
    { log: (...parts: unknown[]) => logged.push(parts.join(" ")) },
  );
  return {
    logged,
    post(headers: Record<string, string>, body: string) {
      const on: Record<string, (chunk?: Buffer) => void> = {};
      let status = 0;
      handler!(
        { headers, on: (event: string, call: (chunk?: Buffer) => void) => (on[event] = call) },
        {
          writeHead(code: number) {
            status = code;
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

/** The signature as the contract says it, written apart from the sample. */
function signed(body: string, at = Math.floor(Date.now() / 1000), id = "msg-1") {
  const mac = createHmac("sha256", SECRET_BYTES).update(`${id}.${at}.${body}`).digest("base64");
  return { "webhook-id": id, "webhook-timestamp": String(at), "webhook-signature": `v1,${mac}` };
}

describe("webhook samples", () => {
  it("PRO-07 EX13: a good signature is accepted and handled once", () => {
    const server = receiver();
    expect(server.post(signed(BODY), BODY)).toBe(200);
    expect(server.post(signed(BODY), BODY)).toBe(200);
    expect(server.logged).toEqual(["TEST-1 received"]);
  });

  it("PRO-07 EX13: one good signature among several is enough", () => {
    const headers = signed(BODY);
    headers["webhook-signature"] = `v1,b2xk ${headers["webhook-signature"]}`;
    expect(receiver().post(headers, BODY)).toBe(200);
  });

  it("PRO-07 EX13: a changed body, an old or future timestamp and a missing header are refused", () => {
    const server = receiver();
    const now = Math.floor(Date.now() / 1000);
    expect(server.post(signed(BODY), BODY.replace("received", "delivered"))).toBe(400);
    expect(server.post(signed(BODY, now - 301), BODY)).toBe(400);
    expect(server.post(signed(BODY, now + 400), BODY)).toBe(400);
    expect(server.post({ ...signed(BODY), "webhook-signature": "" }, BODY)).toBe(400);
    expect(server.logged).toEqual([]);
  });
});
