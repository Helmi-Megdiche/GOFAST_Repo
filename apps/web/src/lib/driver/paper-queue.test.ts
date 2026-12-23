import { describe, expect, it, vi } from "vitest";
import { MAX_ATTACHMENT_BYTES } from "@fastgo/domain";
import type { DocumentUploadResult } from "../data/ports";
import type { DriverDocumentCode } from "../data/driver";
import { createPaperQueue } from "./paper-queue";

const file = (name = "a.pdf", type = "application/pdf", size = 100) =>
  new File([new Uint8Array(size)], name, { type });

/** An upload that answers only when the test says so. */
function setup(over: Partial<Parameters<typeof createPaperQueue>[0]> = {}) {
  const calls: { token: string; kind: DriverDocumentCode; name: string }[] = [];
  const answers: ((result: DocumentUploadResult) => void)[] = [];
  const revoked: string[] = [];
  const onExpired = vi.fn();
  const queue = createPaperQueue({
    upload: (token, kind, f) => {
      calls.push({ token, kind, name: f.name });
      return new Promise((resolve) => answers.push(resolve));
    },
    previewOf: (f) => `blob:${f.name}`,
    revoke: (url) => revoked.push(url),
    needsPreparing: () => false,
    prepare: async (f) => f,
    onExpired,
    ...over,
  });
  const answer = async (result: DocumentUploadResult = { status: "stored" }) => {
    answers.shift()!(result);
    await Promise.resolve();
    await Promise.resolve();
  };
  const status = (kind: DriverDocumentCode) => queue.papers()[kind].state.status;
  return { queue, calls, answer, revoked, onExpired, status };
}

describe("paper queue (FE-05)", () => {
  it("has one empty slot per kind", () => {
    const { queue } = setup();
    expect(Object.keys(queue.papers())).toHaveLength(6);
    expect(queue.papers().cin.state).toEqual({ status: "empty" });
  });

  it("waits for the token, then uploads one file at a time", async () => {
    const { queue, calls, answer, status } = setup();
    queue.pick("cin", file("cin.pdf"));
    queue.pick("licence", file("permis.pdf"));
    expect(calls).toHaveLength(0);
    expect(status("cin")).toBe("waiting");
    queue.setToken("tok");
    expect(calls).toEqual([{ token: "tok", kind: "cin", name: "cin.pdf" }]);
    expect(status("cin")).toBe("uploading");
    expect(status("licence")).toBe("waiting");
    await answer();
    expect(status("cin")).toBe("stored");
    expect(calls).toHaveLength(2);
    await answer();
    expect(status("licence")).toBe("stored");
  });

  it("refuses a wrong type or an oversized file without sending it", () => {
    const { queue, calls } = setup();
    queue.setToken("tok");
    queue.pick("cin", file("a.zip", "application/zip"));
    queue.pick("licence", file("big.pdf", "application/pdf", MAX_ATTACHMENT_BYTES + 1));
    expect(queue.papers().cin.state).toEqual({ status: "refused", reason: "badType" });
    expect(queue.papers().licence.state).toEqual({ status: "refused", reason: "tooLarge" });
    expect(calls).toHaveLength(0);
  });

  it("a new pick replaces the slot: the late answer is ignored and the new file goes after it", async () => {
    const { queue, calls, answer, status, revoked } = setup();
    queue.setToken("tok");
    queue.pick("cin", file("old.pdf"));
    queue.pick("cin", file("new.pdf"));
    expect(revoked).toEqual(["blob:old.pdf"]);
    expect(calls).toHaveLength(1);
    await answer({ status: "refused", reason: "infected" });
    expect(status("cin")).toBe("uploading");
    expect(calls.map((c) => c.name)).toEqual(["old.pdf", "new.pdf"]);
    await answer();
    expect(queue.papers().cin.file?.name).toBe("new.pdf");
    expect(status("cin")).toBe("stored");
  });

  it("keeps the answer's reason, and retries a failed paper", async () => {
    const { queue, calls, answer } = setup();
    queue.setToken("tok");
    queue.pick("cin", file());
    await answer({ status: "wait", retryAfterSeconds: 90 });
    expect(queue.papers().cin.state).toEqual({
      status: "failed",
      reason: "wait",
      retryAfterSeconds: 90,
    });
    queue.retry("cin");
    await answer({ status: "tooManyUploads" });
    expect(queue.papers().cin.state).toEqual({ status: "failed", reason: "tooManyUploads" });
    queue.retry("cin");
    await answer({ status: "refused", reason: "infected" });
    expect(queue.papers().cin.state).toEqual({ status: "refused", reason: "infected" });
    queue.retry("cin");
    expect(calls).toHaveLength(3);
  });

  it("retryUnavailable sends again only what a cut stopped", async () => {
    const { queue, answer, calls, status } = setup();
    queue.setToken("tok");
    queue.pick("cin", file("cin.pdf"));
    await answer({ status: "unavailable" });
    queue.pick("licence", file("permis.pdf"));
    await answer({ status: "tooManyUploads" });
    queue.retryUnavailable();
    expect(status("cin")).toBe("uploading");
    expect(status("licence")).toBe("failed");
    expect(calls).toHaveLength(3);
  });

  it("an expired token keeps the files: they go again with the next one", async () => {
    const { queue, answer, calls, status, onExpired } = setup();
    queue.setToken("tok");
    queue.restore(["insurance"]);
    queue.pick("cin", file("cin.pdf"));
    await answer();
    queue.pick("licence", file("permis.pdf"));
    await answer({ status: "expired" });
    expect(onExpired).toHaveBeenCalledOnce();
    expect(status("cin")).toBe("waiting");
    expect(status("licence")).toBe("waiting");
    // restored after a reload: no file in memory, so it must be picked again
    expect(status("insurance")).toBe("empty");
    expect(calls).toHaveLength(2);
    queue.setToken("tok2");
    await answer();
    await answer();
    expect(calls.slice(2).map((c) => [c.token, c.kind])).toEqual([
      ["tok2", "cin"],
      ["tok2", "licence"],
    ]);
  });

  it("ignores the answer of an upload made with a token that expired meanwhile", async () => {
    const { queue, answer, status, calls } = setup();
    queue.setToken("tok");
    queue.pick("cin", file());
    queue.expire();
    expect(status("cin")).toBe("waiting");
    await answer();
    expect(status("cin")).toBe("waiting");
    queue.setToken("tok2");
    expect(calls).toHaveLength(2);
  });

  it("settle resolves once nothing uploads or waits for a token it has", async () => {
    const { queue, answer } = setup();
    let done = false;
    queue.setToken("tok");
    queue.pick("cin", file());
    queue.pick("licence", file());
    void queue.settle().then(() => (done = true));
    await answer();
    expect(done).toBe(false);
    await answer();
    await Promise.resolve();
    expect(done).toBe(true);
  });

  it("settle does not wait for a token that is not there", async () => {
    const { queue } = setup();
    queue.pick("cin", file());
    await expect(queue.settle()).resolves.toBeUndefined();
  });

  it("prepares a large photo first; the newest pick wins over a slow preparation", async () => {
    const ready: ((f: File) => void)[] = [];
    const { queue, calls, status } = setup({
      needsPreparing: (f) => f.name.startsWith("big"),
      prepare: () => new Promise((resolve) => ready.push(resolve)),
    });
    queue.setToken("tok");
    queue.pick("cin", file("big.heic", "image/heic"));
    expect(status("cin")).toBe("waiting");
    let done = false;
    void queue.settle().then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    ready[0]!(file("big.jpg", "image/jpeg"));
    await Promise.resolve();
    await Promise.resolve();
    expect(calls.map((c) => c.name)).toEqual(["big.jpg"]);
    expect(queue.papers().cin.previewUrl).toBe("blob:big.jpg");

    queue.pick("licence", file("big2.heic", "image/heic"));
    queue.pick("licence", file("small.pdf"));
    ready[1]!(file("big2.jpg", "image/jpeg"));
    await Promise.resolve();
    await Promise.resolve();
    expect(queue.papers().licence.file?.name).toBe("small.pdf");
  });

  it("sends again, or asks again for, what the server says is missing", async () => {
    const { queue, answer, status, calls } = setup();
    queue.setToken("tok");
    queue.restore(["licence"]);
    queue.pick("cin", file());
    await answer();
    queue.missing(["cin", "licence"]);
    expect(status("cin")).toBe("uploading");
    expect(status("licence")).toBe("empty");
    expect(calls).toHaveLength(2);
  });

  it("restore marks stored slots, clear forgets everything", async () => {
    const { queue, answer, revoked, status } = setup();
    queue.setToken("tok");
    queue.restore(["cin", "licence"]);
    expect(status("cin")).toBe("stored");
    queue.pick("insurance", file("ass.pdf"));
    queue.clear();
    expect(status("cin")).toBe("empty");
    expect(status("insurance")).toBe("empty");
    expect(revoked).toEqual(["blob:ass.pdf"]);
    await answer();
    expect(status("insurance")).toBe("empty");
  });
});
