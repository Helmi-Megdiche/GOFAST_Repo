import { describe, expect, it, vi } from "vitest";
import { CLAIM_ATTACHMENT_MAX_BYTES } from "@fastgo/domain";
import { AuthRequiredError } from "../api/errors";
import type { UploadResult } from "../data/claims";
import { createAttachmentQueue } from "./attachment-queue";

/** ESP-06 EX10: the files of a claim upload one at a time, and a send waits for them. */

const file = (name: string, type = "image/png", size = 100) =>
  new File([new Uint8Array(size)], name, { type });
const uploaded = (id: string): UploadResult => ({
  status: "uploaded",
  attachment: { id, name: `${id}.png`, type: "image/png", sizeBytes: 100 },
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup() {
  const sent: { name: string; key: string; answer: (result: UploadResult | Error) => void }[] = [];
  const revoked: string[] = [];
  const errors: unknown[] = [];
  let keys = 0;
  const queue = createAttachmentQueue({
    upload: (picked, key) =>
      new Promise<UploadResult>((resolve, reject) => {
        sent.push({
          name: picked.name,
          key,
          answer: (result) => (result instanceof Error ? reject(result) : resolve(result)),
        });
      }),
    mintKey: () => `key-${++keys}`,
    previewOf: (picked) => (picked.type.startsWith("image/") ? `blob:${picked.name}` : null),
    revoke: (url) => revoked.push(url),
    onError: (error) => errors.push(error),
  });
  const states = () => queue.rows().map((row) => [row.file.name, row.state.status]);
  const idOf = (name: string) => queue.rows().find((row) => row.file.name === name)!.localId;
  return { queue, sent, revoked, errors, states, idOf };
}

describe("attachment queue", () => {
  it("uploads strictly one at a time, in the order picked", async () => {
    const { queue, sent, states } = setup();
    queue.add([file("a.png"), file("b.pdf", "application/pdf")]);
    expect(states()).toEqual([
      ["a.png", "uploading"],
      ["b.pdf", "waiting"],
    ]);
    expect(sent.map((s) => s.name)).toEqual(["a.png"]);
    sent[0]!.answer(uploaded("1"));
    await tick();
    expect(sent.map((s) => s.name)).toEqual(["a.png", "b.pdf"]);
    expect(queue.rows().map((row) => row.previewUrl)).toEqual(["blob:a.png", null]);
  });

  it("a file the local rule refuses is shown and never sent", () => {
    const { queue, sent } = setup();
    queue.add([
      file("big.png", "image/png", CLAIM_ATTACHMENT_MAX_BYTES + 1),
      file("note.docx", "application/msword"),
    ]);
    expect(queue.rows().map((row) => row.state)).toEqual([
      { status: "refused", reason: "tooLarge" },
      { status: "refused", reason: "badType" },
    ]);
    expect(sent).toHaveLength(0);
  });

  it("maps every answer to the row's state", async () => {
    const { queue, sent } = setup();
    const answers: UploadResult[] = [
      { status: "refused", reason: "infected" },
      { status: "refused", reason: "tooManyUnsent" },
      { status: "wait" },
      { status: "unavailable" },
      { status: "refused", reason: "accessDenied" },
    ];
    queue.add(answers.map((_, i) => file(`${i}.png`)));
    for (const [i, answer] of answers.entries()) {
      sent[i]!.answer(answer);
      await tick();
    }
    expect(queue.rows().map((row) => row.state)).toEqual([
      { status: "refused", reason: "infected" },
      { status: "failed", reason: "tooManyUnsent" },
      { status: "failed", reason: "wait" },
      { status: "failed", reason: "unavailable" },
      { status: "refused", reason: "accessDenied" },
    ]);
  });

  it("removing the file being sent ignores its answer, then sends the next", async () => {
    const { queue, sent, states, idOf, revoked } = setup();
    queue.add([file("a.png"), file("b.png")]);
    queue.remove(idOf("a.png"));
    expect(revoked).toEqual(["blob:a.png"]);
    // Still one at a time: the request in flight has not answered yet.
    expect(sent).toHaveLength(1);
    sent[0]!.answer(uploaded("1"));
    await tick();
    expect(sent.map((s) => s.name)).toEqual(["a.png", "b.png"]);
    expect(states()).toEqual([["b.png", "uploading"]]);
  });

  it("RV-39: a retry keeps the key of the row; an expired upload takes a new one", async () => {
    const { queue, sent, idOf, states } = setup();
    queue.add([file("a.png")]);
    sent[0]!.answer({ status: "unavailable" });
    await tick();
    queue.retry(idOf("a.png"));
    expect(sent[1]!.key).toBe(sent[0]!.key);
    sent[1]!.answer(uploaded("1"));
    await tick();
    queue.expire();
    expect(queue.rows()[0]!.state).toEqual({ status: "failed", reason: "expired" });
    queue.retry(idOf("a.png"));
    expect(sent[2]!.key).not.toBe(sent[0]!.key);
    expect(states()).toEqual([["a.png", "uploading"]]);
  });

  it("takes five rows: the extra files are neither added nor sent", () => {
    const { queue, sent } = setup();
    expect(queue.add([file("1.png"), file("2.png"), file("3.png")])).toEqual({ dropped: 0 });
    expect(queue.add([file("4.png"), file("5.png"), file("6.png")])).toEqual({ dropped: 1 });
    expect(queue.rows().map((row) => row.file.name)).toEqual([
      "1.png",
      "2.png",
      "3.png",
      "4.png",
      "5.png",
    ]);
    expect(sent).toHaveLength(1);
  });

  it("settle waits for every upload and gives the attachments in the order shown", async () => {
    const { queue, sent } = setup();
    queue.add([file("a.png"), file("b.png")]);
    const done = vi.fn();
    void queue.settle().then(done);
    sent[0]!.answer(uploaded("1"));
    await tick();
    expect(done).not.toHaveBeenCalled();
    sent[1]!.answer(uploaded("2"));
    await tick();
    expect(done.mock.calls[0]![0].map((a: { id: string }) => a.id)).toEqual(["1", "2"]);
    expect(await setup().queue.settle()).toEqual([]);
  });

  it("settle gives null when a row is refused or failed", async () => {
    const { queue, sent } = setup();
    queue.add([file("a.png")]);
    const settled = queue.settle();
    sent[0]!.answer({ status: "unavailable" });
    expect(await settled).toBeNull();
  });

  it("clear empties the queue, revokes the previews, and releases a waiting send", async () => {
    const { queue, sent, revoked } = setup();
    queue.add([file("a.png")]);
    const settled = queue.settle();
    queue.clear();
    expect(await settled).toBeNull();
    expect(queue.rows()).toEqual([]);
    expect(revoked).toEqual(["blob:a.png"]);
    sent[0]!.answer(uploaded("1"));
    await tick();
    expect(queue.rows()).toEqual([]);
  });

  it("a thrown 401 is reported and the row can be sent again", async () => {
    const { queue, sent, errors } = setup();
    queue.add([file("a.png")]);
    sent[0]!.answer(new AuthRequiredError());
    await tick();
    expect(errors[0]).toBeInstanceOf(AuthRequiredError);
    expect(queue.rows()[0]!.state).toEqual({ status: "failed", reason: "unavailable" });
  });
});
