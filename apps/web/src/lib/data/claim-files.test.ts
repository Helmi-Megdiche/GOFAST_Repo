import { beforeEach, describe, expect, it } from "vitest";
import { CLAIM_ATTACHMENT_MAX_BYTES } from "@fastgo/domain";
import { setClock } from "../order/clock";
import { useMemoryStorage } from "../storage";
import { createMockClaims } from "./mock-adapters";
import type { Session } from "./session";

/** ESP-06 EX10: the mock server's files, behind the same port as the API's. Fake data only. */

const session = (accountId: string): Session => ({
  accountId,
  userId: accountId,
  role: null,
  kind: "customer",
  contract: null,
  phoneVerified: true,
  maskedPhone: "",
});
const customer = session("acc-customer");
const picked = new File(["abc"], "colis.png", { type: "image/png" });

beforeEach(() => {
  useMemoryStorage();
  setClock(() => Date.parse("2026-11-07T10:00:00Z"));
});

describe("mock claim files", () => {
  it("applies the file rule to an upload", async () => {
    const port = createMockClaims();
    const big = new File([new Uint8Array(CLAIM_ATTACHMENT_MAX_BYTES + 1)], "big.png", {
      type: "image/png",
    });
    expect(await port.uploadAttachment(customer, big, "k")).toEqual({
      status: "refused",
      reason: "tooLarge",
    });
    expect(await port.uploadAttachment(customer, new File(["x"], "a.docx"), "k")).toEqual({
      status: "refused",
      reason: "badType",
    });
  });

  it("opens a sent file for the claim's owner only; anything else is not found", async () => {
    const port = createMockClaims();
    const upload = await port.uploadAttachment(customer, picked, "k");
    if (upload.status !== "uploaded") throw new Error("expected uploaded");
    const { id } = upload.attachment;
    expect(upload.attachment).toMatchObject({ name: "colis.png", sizeBytes: 3, type: "image/png" });
    const sent = await port.postMessage(
      customer,
      "T-2041",
      { message: "Voir la photo.", attachments: [upload.attachment] },
      "m",
    );
    expect(sent.status).toBe("sent");
    const opened = await port.openAttachment(customer, "T-2041", id);
    if (opened.status !== "ok") throw new Error("expected ok");
    expect(await opened.file.text()).toBe("abc");
    const notFound = { status: "notFound" };
    expect(await port.openAttachment(session("acc-other"), "T-2041", id)).toEqual(notFound);
    expect(await port.openAttachment(customer, "T-1988", id)).toEqual(notFound);
    expect(await port.openAttachment(customer, "T-2041", "unknown")).toEqual(notFound);
  });
});
