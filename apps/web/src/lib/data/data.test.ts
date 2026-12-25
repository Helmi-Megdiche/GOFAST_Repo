import { beforeEach, describe, expect, it } from "vitest";
import { MAX_ATTACHMENT_BYTES } from "@fastgo/domain";
import { setClock } from "../order/clock";
import { useMemoryStorage } from "../storage";
import { requestCaptchaToken } from "./captcha";
import { submitContact, type ContactInput } from "./contact";
import { createMockContact, createMockDriverApplication } from "./mock-adapters";
import type { ContactSubmission } from "./ports";
import { DRIVER_DOCUMENTS, receivedDriverApplications, resetDriverApplications } from "./driver";
import { getFaq } from "./faq";
import { FOUND_TRACKING_CODE } from "./fixtures/tracking";
import { readTable } from "./mock-db";
import { ACCOUNT_ORDERS, type AccountOrder } from "./order-model";
import { getServiceOffers } from "./services";
import { lookupTracking, publicTrackingOf } from "./tracking";
import { checkZone } from "./zones";

describe("lookupTracking", () => {
  beforeEach(() => {
    useMemoryStorage();
    setClock(() => Date.parse("2026-11-04T08:30:00Z"));
  });

  it("normalizes the code: case and surrounding spaces", async () => {
    for (const code of ["FG-7K4M-2QXP", "fg-7k4m-2qxp", "  fg-7k4m-2qxp "]) {
      expect((await lookupTracking(code)).status, code).toBe("found");
    }
  });

  it("finds the fixture in_transit with its estimated time and order history", async () => {
    const result = await lookupTracking("FG-7K4M-2QXP");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.tracking.status).toBe("in_transit");
    expect(result.tracking.etaUtc).toBe("2026-11-04T13:20:00Z");
    expect(result.tracking.history.map((entry) => entry.status)).toEqual([
      "received",
      "confirmed",
      "assigned",
      "picked_up",
      "in_transit",
    ]);
    // Cities stay null until GOFAST gives the launch cities: the page prints the placeholder.
    expect(result.tracking.fromCity).toBeNull();
    expect(result.tracking.toCity).toBeNull();
  });

  it("publicTrackingOf keys are exactly the R405 allowlist", async () => {
    const tracking = publicTrackingOf(FOUND_TRACKING_CODE)!;
    expect(Object.keys(tracking).sort()).toEqual([
      "etaUtc",
      "fromCity",
      "history",
      "parcelCount",
      "parcelOutcomes",
      "status",
      "toCity",
    ]);
  });

  it("publicTrackingOf leaks no name, phone or address of any fixture order", () => {
    publicTrackingOf(FOUND_TRACKING_CODE); // seeds
    const orders = Object.values(readTable<AccountOrder>(ACCOUNT_ORDERS));
    expect(orders.length).toBeGreaterThan(10);
    for (const order of orders) {
      const json = JSON.stringify(publicTrackingOf(order.code));
      for (const secret of [
        order.sender.name,
        order.sender.phone,
        order.sender.address,
        order.recipient.name,
        order.recipient.phone,
        order.recipient.address,
      ]) {
        if (secret) expect(json, `${order.code} ${secret}`).not.toContain(secret);
      }
    }
  });

  it("answers null or not-found for an unknown code with a valid format", async () => {
    expect(publicTrackingOf("FG-0000-0000")).toBeNull();
    expect(await lookupTracking("FG-0000-0000")).toEqual({ status: "not-found" });
  });

  it("refuses an invalid format", async () => {
    expect(await lookupTracking("12345")).toEqual({ status: "invalid-format" });
    expect(await lookupTracking("")).toEqual({ status: "invalid-format" });
  });
});

describe("checkZone", () => {
  it("is in zone for the known addresses, with the services", async () => {
    expect(await checkZone("Rue Ibn Khaldoun")).toEqual({
      status: "in-zone",
      services: ["express", "standard", "scheduled"],
      zone: "A",
    });
    expect((await checkZone("  avenue HABIB Bourguiba, Tunis ")).status).toBe("in-zone");
  });

  it("is out of zone for Route de Sousse", async () => {
    expect(await checkZone("Route de Sousse, km 40")).toEqual({ status: "out-of-zone" });
  });

  it("is unknown for any other address", async () => {
    expect(await checkZone("12 rue des Orangers")).toEqual({ status: "unknown" });
  });
});

describe("getServiceOffers", () => {
  it("invents no price, hour, limit or fee", async () => {
    const catalog = await getServiceOffers();
    expect(catalog.offers.map((offer) => offer.code)).toEqual(["express", "standard", "scheduled"]);
    for (const offer of catalog.offers) {
      expect(offer.fromPriceMillimes).toBeNull();
      expect(offer.cutoffTime).toBeNull();
    }
    for (const type of catalog.parcelTypes)
      expect([type.maxWeightG, type.maxSideCm]).toEqual([null, null]);
    expect(catalog.forbiddenObjects).toBeNull();
    for (const extra of catalog.extras) expect(extra.feeMillimes).toBeNull();
  });
});

describe("getFaq", () => {
  it("answers only the price question for now", async () => {
    const faq = await getFaq();
    expect(faq.questions.filter((question) => question.answered).map((q) => q.code)).toEqual([
      "price",
    ]);
  });
});

const baseContact: ContactInput = {
  type: "question",
  name: "Test Client",
  phone: "+216 20 000 000",
  email: "client@example.com",
  trackingCode: "",
  message: "Bonjour",
  attachment: null,
  captchaToken: "",
};

describe("submitContact", () => {
  it("opens a ticket when the captcha token is valid", async () => {
    const token = await requestCaptchaToken();
    const result = await submitContact({ ...baseContact, captchaToken: token });
    expect(result.status).toBe("created");
  });

  it("refuses a missing, forged or reused captcha", async () => {
    expect(await submitContact(baseContact)).toEqual({ status: "error", code: "captcha-failed" });
    expect(await submitContact({ ...baseContact, captchaToken: "forged" })).toEqual({
      status: "error",
      code: "captcha-failed",
    });
    const token = await requestCaptchaToken();
    await submitContact({ ...baseContact, captchaToken: token });
    expect((await submitContact({ ...baseContact, captchaToken: token })).status).toBe("error");
  });

  it("accepts exactly 5 MB and refuses one byte more", async () => {
    const exact = await submitContact({
      ...baseContact,
      captchaToken: await requestCaptchaToken(),
      attachment: { name: "a.pdf", sizeBytes: MAX_ATTACHMENT_BYTES },
    });
    expect(exact.status).toBe("created");
    const over = await submitContact({
      ...baseContact,
      captchaToken: await requestCaptchaToken(),
      attachment: { name: "a.pdf", sizeBytes: MAX_ATTACHMENT_BYTES + 1 },
    });
    expect(over).toEqual({ status: "error", code: "attachment-too-large" });
  });

  it("refuses a malformed tracking code, accepts an empty one", async () => {
    const bad = await submitContact({
      ...baseContact,
      trackingCode: "nope",
      captchaToken: await requestCaptchaToken(),
    });
    expect(bad).toEqual({ status: "error", code: "invalid-tracking-code" });
  });
});

describe("the mock driver application port (FE-05)", () => {
  const pdf = (bytes = 1000, type = "application/pdf") =>
    new File([new Uint8Array(bytes)], "doc.pdf", { type });
  const port = createMockDriverApplication();
  const start = async () => {
    const result = await port.start(await requestCaptchaToken());
    if (result.status !== "started") throw new Error(result.status);
    return result.token;
  };
  const application = (token: string) => ({
    token,
    fullName: "Test Livreur",
    phone: "20000000",
    vehicle: "motorbike" as const,
  });
  const sendAll = async (token: string) => {
    for (const kind of DRIVER_DOCUMENTS) await port.upload(token, kind, pdf());
  };

  it("needs a solved captcha, then creates the application once per token", async () => {
    expect(await port.start("nope")).toEqual({ status: "captchaFailed" });
    const token = await start();
    await sendAll(token);
    const first = await port.submit(application(token));
    expect(first).toMatchObject({ status: "created", reference: "CL-0731" });
    expect(await port.submit(application(token))).toEqual(first);
  });
  it("applies the 5 MB and type rule to each document", async () => {
    const token = await start();
    for (const kind of DRIVER_DOCUMENTS) {
      expect(await port.upload(token, kind, pdf(MAX_ATTACHMENT_BYTES))).toEqual({
        status: "stored",
      });
      expect(await port.upload(token, kind, pdf(MAX_ATTACHMENT_BYTES + 1))).toEqual({
        status: "refused",
        reason: "tooLarge",
      });
      expect(await port.upload(token, kind, pdf(10, "application/zip"))).toEqual({
        status: "refused",
        reason: "badType",
      });
    }
  });
  it("names the missing documents, and refuses an unknown token", async () => {
    const token = await start();
    await port.upload(token, "cin", pdf());
    expect(await port.submit(application(token))).toEqual({
      status: "missing",
      documents: DRIVER_DOCUMENTS.filter((kind) => kind !== "cin"),
    });
    expect(await port.upload("other", "cin", pdf())).toEqual({ status: "expired" });
    expect(await port.submit(application("other"))).toEqual({ status: "expired" });
  });
  it("keeps only name, type and size of each document, in memory: nothing in localStorage", async () => {
    const storage = useMemoryStorage();
    resetDriverApplications();
    const token = await start();
    await sendAll(token);
    await port.submit(application(token));
    expect(storage.size).toBe(0);
    const [row] = receivedDriverApplications();
    expect(row?.documents.cin).toEqual({
      name: "doc.pdf",
      type: "application/pdf",
      sizeBytes: 1000,
    });
    expect(JSON.stringify(receivedDriverApplications())).not.toMatch(/Test Livreur|20000000/);
  });
});

describe("the mock contact port (FE-06, GH-33)", () => {
  const file = (bytes: number) => new File([new Uint8Array(bytes)], "a.pdf");
  const submission = (over: Partial<ContactSubmission> = {}): ContactSubmission => ({
    type: "question",
    name: "Test Client",
    phone: "+216 20 000 000",
    email: "client@example.com",
    trackingCode: "",
    message: "Bonjour",
    attachment: null,
    captcha: "",
    locale: "fr",
    ...over,
  });

  it("opens a ticket, and gives the same answers as the model for each refusal", async () => {
    const port = createMockContact();
    const ok = await port.submit(submission({ captcha: await requestCaptchaToken() }), "k");
    expect(ok).toMatchObject({ status: "created", receiptEmail: false });
    expect(await port.submit(submission(), "k")).toEqual({ status: "captchaFailed" });
    expect(
      await port.submit(
        submission({
          attachment: file(MAX_ATTACHMENT_BYTES + 1),
          captcha: await requestCaptchaToken(),
        }),
        "k",
      ),
    ).toEqual({ status: "invalid", fields: { attachment: "attachmentTooLarge" }, other: false });
    expect(
      await port.submit(
        submission({ trackingCode: "nope", captcha: await requestCaptchaToken() }),
        "k",
      ),
    ).toEqual({ status: "invalid", fields: { trackingCode: "trackingInvalid" }, other: false });
  });
});
