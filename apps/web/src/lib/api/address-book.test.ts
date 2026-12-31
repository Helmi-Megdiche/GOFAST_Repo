import { beforeEach, describe, expect, it, vi } from "vitest";
import { useMemoryStorage } from "../storage";
import { clearSessionCopy } from "../data/session";
import type { Session } from "../data/session";
import { AuthRequiredError, NetworkError, ServerError } from "./errors";
import { createApiClient } from "./client";
import { createApiAddressBook } from "./address-book";

/**
 * GH-20 (20-e): the address book on the real API (8 routes under /v1/me). Fake fetch, no network.
 * Every status code the contract lists has a case. The PATCH of the contract replaces the row, so
 * the text fields are always sent, and the recipient language only when the caller gives one (the
 * stored one stays otherwise). Values are distinct so a swapped field fails.
 */

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const err = (code: string, fields: { name: string; reason: string }[] = []) => ({
  error: { code, message: "x", fields, trace_id: "tr-9" },
});

const SESSION = { accountId: "acc-1", userId: "usr-1" } as unknown as Session;
const ADDRESS_ID = "0b6f7f0e-1111-4222-8333-444455550001";
const RECIPIENT_ID = "0b6f7f0e-1111-4222-8333-444455550002";

const address = (over: Record<string, unknown> = {}) => ({
  id: ADDRESS_ID,
  label: "Bureau",
  text: "12 Avenue Habib Bourguiba",
  landmark: "Face à la poste",
  ...over,
});
const recipient = (over: Record<string, unknown> = {}) => ({
  id: RECIPIENT_ID,
  name: "Sami Test",
  phone: "+21620111222",
  address: "3 Rue Ibn Khaldoun",
  landmark: "2e étage",
  locale: "ar",
  ...over,
});

type Call = { method: string; path: string; body: string; cache: string };

function setup(respond: (call: Call) => Promise<Response> | Response) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (request: Request) => {
    const call: Call = {
      method: request.method,
      path: new URL(request.url).pathname,
      body: await request.text(),
      cache: request.cache,
    };
    calls.push(call);
    return respond(call);
  });
  const book = createApiAddressBook(
    createApiClient({ fetch: fetchImpl, baseUrl: "http://web.test" }),
  );
  return { calls, book };
}

beforeEach(() => useMemoryStorage());

describe("list", () => {
  it("reads both lists and never uses the HTTP cache", async () => {
    const { calls, book } = setup((c) =>
      json(200, c.path === "/v1/me/addresses" ? [address()] : [recipient()]),
    );
    const result = await book.list(SESSION);
    expect(result).toEqual({ addresses: [address()], recipients: [recipient()] });
    expect(calls.map((c) => c.path).sort()).toEqual(["/v1/me/addresses", "/v1/me/recipients"]);
    expect(calls.every((c) => c.cache === "no-store")).toBe(true);
  });

  it("fails as a whole when one call fails, never an empty list for the failed one (RV-28)", async () => {
    const { book } = setup((c) =>
      c.path === "/v1/me/addresses" ? json(200, [address()]) : json(500, err("INTERNAL")),
    );
    await expect(book.list(SESSION)).rejects.toBeInstanceOf(ServerError);
  });

  it("401 throws AuthRequiredError", async () => {
    const { book } = setup(() => json(401, err("AUTH_REQUIRED")));
    await expect(book.list(SESSION)).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it("403 throws ServerError (staff roles never see the screen)", async () => {
    const { book } = setup(() => json(403, err("ACCESS_DENIED")));
    await expect(book.list(SESSION)).rejects.toBeInstanceOf(ServerError);
  });

  it("a cut throws NetworkError", async () => {
    const book = createApiAddressBook(
      createApiClient({
        fetch: () => Promise.reject(new TypeError("cut")),
        baseUrl: "http://web.test",
      }),
    );
    await expect(book.list(SESSION)).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("addresses", () => {
  const input = { label: "Bureau", text: "12 Avenue Habib Bourguiba", landmark: "" };

  it("create: POST the three fields, 201 gives the saved row", async () => {
    const { calls, book } = setup(() => json(201, address({ landmark: "" })));
    const result = await book.createAddress(SESSION, input);
    expect(result).toEqual({ status: "ok", value: address({ landmark: "" }) });
    expect(calls[0]).toMatchObject({ method: "POST", path: "/v1/me/addresses" });
    expect(JSON.parse(calls[0]!.body)).toEqual(input);
  });

  it("create: 400 gives the field names", async () => {
    const { book } = setup(() =>
      json(400, err("VALIDATION_FAILED", [{ name: "text", reason: "required" }])),
    );
    expect(await book.createAddress(SESSION, input)).toEqual({
      status: "invalid",
      fields: ["text"],
    });
  });

  it("create: 403 is forbidden, 401 throws, 500 throws", async () => {
    expect(
      await setup(() => json(403, err("ACCESS_DENIED"))).book.createAddress(SESSION, input),
    ).toEqual({ status: "forbidden" });
    await expect(
      setup(() => json(401, err("AUTH_REQUIRED"))).book.createAddress(SESSION, input),
    ).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(
      setup(() => json(500, err("INTERNAL"))).book.createAddress(SESSION, input),
    ).rejects.toBeInstanceOf(ServerError);
  });

  it("update: PATCH by id with the full text fields (the contract replaces the row)", async () => {
    const { calls, book } = setup(() => json(200, address({ label: "Maison" })));
    const result = await book.updateAddress(SESSION, ADDRESS_ID, {
      ...input,
      label: "Maison",
      landmark: "Face à la poste",
    });
    expect(result).toEqual({ status: "ok", value: address({ label: "Maison" }) });
    expect(calls[0]).toMatchObject({ method: "PATCH", path: `/v1/me/addresses/${ADDRESS_ID}` });
    expect(JSON.parse(calls[0]!.body)).toEqual({
      label: "Maison",
      text: "12 Avenue Habib Bourguiba",
      landmark: "Face à la poste",
    });
  });

  it("update: 404 is notFound, 400 gives the fields", async () => {
    expect(
      await setup(() => json(404, err("NOT_FOUND"))).book.updateAddress(SESSION, ADDRESS_ID, input),
    ).toEqual({ status: "notFound" });
    expect(
      await setup(() =>
        json(400, err("VALIDATION_FAILED", [{ name: "label", reason: "required" }])),
      ).book.updateAddress(SESSION, ADDRESS_ID, input),
    ).toEqual({ status: "invalid", fields: ["label"] });
  });

  it("delete: 204 is ok, 404 is notFound, 500 throws", async () => {
    const ok = setup(() => new Response(null, { status: 204 }));
    expect(await ok.book.deleteAddress(SESSION, ADDRESS_ID)).toEqual({ status: "ok", value: null });
    expect(ok.calls[0]).toMatchObject({ method: "DELETE", path: `/v1/me/addresses/${ADDRESS_ID}` });
    expect(
      await setup(() => json(404, err("NOT_FOUND"))).book.deleteAddress(SESSION, ADDRESS_ID),
    ).toEqual({ status: "notFound" });
    await expect(
      setup(() => json(500, err("INTERNAL"))).book.deleteAddress(SESSION, ADDRESS_ID),
    ).rejects.toBeInstanceOf(ServerError);
  });
});

describe("recipients", () => {
  const input = {
    name: "Sami Test",
    phone: "+21620111222",
    address: "3 Rue Ibn Khaldoun",
    landmark: "2e étage",
  };

  it("create: POST, 201, locale sent only when given", async () => {
    const withLocale = setup(() => json(201, recipient()));
    expect(await withLocale.book.createRecipient(SESSION, { ...input, locale: "ar" })).toEqual({
      status: "ok",
      value: recipient(),
    });
    expect(withLocale.calls[0]).toMatchObject({ method: "POST", path: "/v1/me/recipients" });
    expect(JSON.parse(withLocale.calls[0]!.body)).toEqual({ ...input, locale: "ar" });

    const without = setup(() => json(201, recipient()));
    await without.book.createRecipient(SESSION, input);
    expect(JSON.parse(without.calls[0]!.body)).toEqual(input);
  });

  it("create twice with the same phone makes two calls and no web-side dedup", async () => {
    const { calls, book } = setup(() => json(201, recipient()));
    await book.createRecipient(SESSION, input);
    await book.createRecipient(SESSION, input);
    expect(calls).toHaveLength(2);
  });

  it("update: the stored language stays unless the caller changed it", async () => {
    const same = setup(() => json(200, recipient({ name: "Sami Nouveau" })));
    await same.book.updateRecipient(SESSION, RECIPIENT_ID, { ...input, name: "Sami Nouveau" });
    expect(same.calls[0]).toMatchObject({
      method: "PATCH",
      path: `/v1/me/recipients/${RECIPIENT_ID}`,
    });
    expect(JSON.parse(same.calls[0]!.body)).toEqual({ ...input, name: "Sami Nouveau" });
    expect("locale" in JSON.parse(same.calls[0]!.body)).toBe(false);

    const changed = setup(() => json(200, recipient({ locale: "en" })));
    await changed.book.updateRecipient(SESSION, RECIPIENT_ID, { ...input, locale: "en" });
    expect(JSON.parse(changed.calls[0]!.body).locale).toBe("en");
  });

  it("update: 400, 403, 404 map; 401 throws", async () => {
    const run = (response: Response) =>
      setup(() => response).book.updateRecipient(SESSION, RECIPIENT_ID, input);
    expect(
      await run(json(400, err("VALIDATION_FAILED", [{ name: "phone", reason: "format" }]))),
    ).toEqual({
      status: "invalid",
      fields: ["phone"],
    });
    expect(await run(json(403, err("ACCESS_DENIED")))).toEqual({ status: "forbidden" });
    expect(await run(json(404, err("NOT_FOUND")))).toEqual({ status: "notFound" });
    await expect(run(json(401, err("AUTH_REQUIRED")))).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it("delete: 204, 404, network cut", async () => {
    expect(
      await setup(() => new Response(null, { status: 204 })).book.deleteRecipient(
        SESSION,
        RECIPIENT_ID,
      ),
    ).toEqual({ status: "ok", value: null });
    expect(
      await setup(() => json(404, err("NOT_FOUND"))).book.deleteRecipient(SESSION, RECIPIENT_ID),
    ).toEqual({ status: "notFound" });
    const cut = createApiAddressBook(
      createApiClient({
        fetch: () => Promise.reject(new TypeError("cut")),
        baseUrl: "http://web.test",
      }),
    );
    await expect(cut.deleteRecipient(SESSION, RECIPIENT_ID)).rejects.toBeInstanceOf(NetworkError);
  });
});

// RV-18, R902 (twin b of RV-12): after sign-out no book row stays in any memory cache. The adapter
// keeps nothing between calls, nothing is written to a browser store, and the next read goes to
// the server again with the HTTP cache switched off (so Back and the router cache cannot replay a row).
describe("after sign-out", () => {
  it("keeps no book row in any storage and re-reads from the server with no-store", async () => {
    const stores = useMemoryStorage();
    let signedOut = false;
    const { calls, book } = setup((c) =>
      signedOut
        ? json(401, err("UNAUTHENTICATED"))
        : json(200, c.path === "/v1/me/addresses" ? [address()] : [recipient()]),
    );
    await book.list(SESSION);
    clearSessionCopy();
    signedOut = true;

    for (const value of stores.values()) {
      expect(value).not.toContain("Face à la poste");
      expect(value).not.toContain("Sami Test");
    }
    await expect(book.list(SESSION)).rejects.toBeInstanceOf(AuthRequiredError);
    expect(calls).toHaveLength(4);
    expect(calls.every((c) => c.cache === "no-store")).toBe(true);
  });
});

describe("CMD-02: the map pin on the wire", () => {
  const pin = { x: 10.181532, y: 36.806495 };
  const input = { label: "Bureau", text: "12 Rue A", landmark: "" };
  const contact = { name: "Sami Test", phone: "+21620111222", address: "3 Rue B", landmark: "" };

  it("CMD-02: sends a value or null as given, and nothing when the caller gives none", async () => {
    for (const sent of [{ ...input, pin }, { ...input, pin: null }, input]) {
      const { calls, book } = setup(() => json(200, address({ pin })));
      await book.createAddress(SESSION, sent);
      await book.updateAddress(SESSION, ADDRESS_ID, sent);
      expect(calls.map((c) => JSON.parse(c.body))).toEqual([sent, sent]);
    }
    for (const sent of [{ ...contact, pin }, { ...contact, pin: null }, contact]) {
      const { calls, book } = setup(() => json(200, recipient({ pin })));
      await book.createRecipient(SESSION, sent);
      await book.updateRecipient(SESSION, RECIPIENT_ID, sent);
      expect(calls.map((c) => JSON.parse(c.body))).toEqual([sent, sent]);
    }
  });

  it("CMD-02: the list gives the stored pins back", async () => {
    const { book } = setup((c) =>
      json(200, c.path === "/v1/me/addresses" ? [address({ pin })] : [recipient({ pin: null })]),
    );
    expect(await book.list(SESSION)).toEqual({
      addresses: [address({ pin })],
      recipients: [recipient({ pin: null })],
    });
  });
});

describe("CMD-02: the délégation of a saved address", () => {
  const input = { label: "Bureau", text: "12 Avenue Habib Bourguiba", landmark: "" };

  it("is sent as zone_id and read back as zoneId", async () => {
    const { calls, book } = setup(() => json(201, address({ zone_id: "zone-1" })));
    const result = await book.createAddress(SESSION, { ...input, zoneId: "zone-1" });
    expect(JSON.parse(calls[0]!.body)).toEqual({ ...input, zone_id: "zone-1" });
    expect(result).toMatchObject({ status: "ok", value: { zoneId: "zone-1" } });
  });
});
