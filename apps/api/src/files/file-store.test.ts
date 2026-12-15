import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { FileStoreUnavailable, S3FileStore } from "./file-store.ts";

// GH-27 review S2: the real S3 client against a small S3 stand-in that, like AWS and MinIO, answers 404 NoSuchBucket to a PUT of an
// object into a bucket that does not exist. (SeaweedFS makes the bucket on its own at the first PUT, so only a stand-in can show the
// retry; the route is also tested against the real SeaweedFS in src/int/contact.int.test.ts.)

type Log = string[];
function standIn(opts: { createFails?: boolean } = {}) {
  const log: Log = [];
  const state = { bucket: false, objects: new Set<string>() };
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0]!;
    const isBucket = path.split("/").filter(Boolean).length === 1;
    log.push(`${req.method} ${isBucket ? "bucket" : "object"}`);
    req.resume();
    req.on("end", () => {
      const xml = (code: string, status: number) => {
        res.writeHead(status, { "content-type": "application/xml" });
        res.end(
          `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`,
        );
      };
      if (req.method === "HEAD" && isBucket) {
        res.writeHead(state.bucket ? 200 : 404).end();
      } else if (req.method === "PUT" && isBucket) {
        if (opts.createFails) return xml("InternalError", 500);
        state.bucket = true;
        res.writeHead(200).end();
      } else if (req.method === "PUT") {
        if (!state.bucket) return xml("NoSuchBucket", 404);
        state.objects.add(path);
        res.writeHead(200, { etag: '"x"' }).end();
      } else {
        res.writeHead(405).end();
      }
    });
  });
  return { server, log, state };
}
const open: Server[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});
async function storeOn(s: ReturnType<typeof standIn>) {
  open.push(s.server);
  await new Promise<void>((r) => s.server.listen(0, "127.0.0.1", r));
  return new S3FileStore(
    {
      endpoint: `http://127.0.0.1:${(s.server.address() as AddressInfo).port}`,
      bucket: "gofast-files",
      accessKey: "fakekey",
      secretKey: "fakesecretfakesecret",
      region: "us-east-1",
    },
    { connectMs: 500, requestMs: 2_000 },
  );
}

describe("GH-27 S2: put on a store with no bucket", () => {
  it("makes the bucket once and sends the object again: the first upload succeeds", async () => {
    const s = standIn();
    const store = await storeOn(s);
    await store.put("contact/a", Buffer.from("x"), "application/pdf");
    expect([...s.state.objects]).toEqual(["/gofast-files/contact/a"]);
    expect(s.log.filter((l) => l === "PUT bucket")).toHaveLength(1);
    expect(s.log.filter((l) => l === "PUT object")).toHaveLength(2); // refused once, accepted once
    // the next upload finds the bucket: no second bucket call
    await store.put("contact/b", Buffer.from("y"), "application/pdf");
    expect(s.log.filter((l) => l === "PUT bucket")).toHaveLength(1);
    store.destroy();
  });

  it("is 503 material (FileStoreUnavailable) when the bucket cannot be made, after one try only", async () => {
    const s = standIn({ createFails: true });
    const store = await storeOn(s);
    await expect(
      store.put("contact/a", Buffer.from("x"), "application/pdf"),
    ).rejects.toBeInstanceOf(FileStoreUnavailable);
    expect(s.log.filter((l) => l === "PUT object")).toHaveLength(1); // no second object try
    store.destroy();
  });

  it("a store that is down is FileStoreUnavailable at once (no bucket call is made)", async () => {
    const down = new S3FileStore(
      {
        endpoint: "http://127.0.0.1:9",
        bucket: "b",
        accessKey: "k",
        secretKey: "s".repeat(16),
        region: "us-east-1",
      },
      { connectMs: 300, requestMs: 500 },
    );
    await expect(down.put("contact/a", Buffer.from("x"), "application/pdf")).rejects.toBeInstanceOf(
      FileStoreUnavailable,
    );
    down.destroy();
  });
});
