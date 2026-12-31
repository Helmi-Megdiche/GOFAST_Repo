import type { SavedAddress, SavedRecipient } from "../data/address-book";
import type { AddressBookPort, AddressInput, BookResult, RecipientInput } from "../data/ports";
import type { createApiClient } from "./client";
import { AuthRequiredError, ServerError, fieldNamesOf, traceIdOf } from "./errors";

type Client = ReturnType<typeof createApiClient>;

/**
 * GH-20 (20-e): the address book on the real API, 8 routes under /v1/me. R902: the rows are personal
 * data, so the reads are `no-store` (pinned by address-book.test.ts; no HTTP cache copy of an answer)
 * and the writes carry the same option, which no test pins. Nothing is kept here: the adapter has
 * no state. RV-28: no mock row ever comes from this file.
 *
 * The contract's PATCH replaces the text fields, so the caller always sends all of them; `locale` of
 * a recipient is sent only when the caller gives one (the stored language stays otherwise).
 */
const NO_STORE = { cache: "no-store" } as const;

/** 401 throws; every other status the caller has no case for is a ServerError with the trace id only. */
function fail(status: number, error: unknown): never {
  if (status === 401) throw new AuthRequiredError();
  throw new ServerError(traceIdOf(error));
}

/** The statuses all the writes share: 400 fields, 403 forbidden, 404 gone. */
function refusal(status: number, error: unknown): BookResult<never> {
  if (status === 400) return { status: "invalid", fields: fieldNamesOf(error) };
  if (status === 403) return { status: "forbidden" };
  if (status === 404) return { status: "notFound" };
  return fail(status, error);
}

/** The API says `zone_id`, the screens `zoneId`. */
function saved<T>(row: { zone_id?: string | null }): T {
  const { zone_id, ...rest } = row;
  return (zone_id === undefined ? rest : { ...rest, zoneId: zone_id }) as T;
}

export function createApiAddressBook(client: Client): AddressBookPort {
  // An omitted pin stays omitted: the server then decides by the text (CMD-02).
  const pinOf = (input: { pin?: AddressInput["pin"] }) =>
    input.pin === undefined ? {} : { pin: input.pin };
  const zoneOf = (input: { zoneId?: string | null }) =>
    input.zoneId === undefined ? {} : { zone_id: input.zoneId };
  const addressBody = (input: AddressInput) => ({
    label: input.label,
    text: input.text,
    landmark: input.landmark,
    ...pinOf(input),
    ...zoneOf(input),
  });
  const recipientBody = (input: RecipientInput) => ({
    name: input.name,
    phone: input.phone,
    address: input.address,
    landmark: input.landmark,
    ...(input.locale ? { locale: input.locale } : {}),
    ...pinOf(input),
    ...zoneOf(input),
  });

  return {
    kind: "api",

    async list() {
      const [addresses, recipients] = await Promise.all([
        client.GET("/v1/me/addresses", NO_STORE),
        client.GET("/v1/me/recipients", NO_STORE),
      ]);
      if (!addresses.response.ok || !addresses.data)
        fail(addresses.response.status, addresses.error);
      if (!recipients.response.ok || !recipients.data)
        fail(recipients.response.status, recipients.error);
      return {
        addresses: addresses.data.map((row) => saved<SavedAddress>(row)),
        recipients: recipients.data.map((row) => saved<SavedRecipient>(row)),
      };
    },

    async createAddress(_session, input) {
      const { data, error, response } = await client.POST("/v1/me/addresses", {
        ...NO_STORE,
        body: addressBody(input),
      });
      if (response.ok && data) return { status: "ok", value: saved<SavedAddress>(data) };
      return refusal(response.status, error);
    },

    async updateAddress(_session, id, input) {
      const { data, error, response } = await client.PATCH("/v1/me/addresses/{id}", {
        ...NO_STORE,
        params: { path: { id } },
        body: addressBody(input),
      });
      if (response.ok && data) return { status: "ok", value: saved<SavedAddress>(data) };
      return refusal(response.status, error);
    },

    async deleteAddress(_session, id) {
      const { error, response } = await client.DELETE("/v1/me/addresses/{id}", {
        ...NO_STORE,
        params: { path: { id } },
      });
      if (response.ok) return { status: "ok", value: null };
      return refusal(response.status, error);
    },

    async createRecipient(_session, input) {
      const { data, error, response } = await client.POST("/v1/me/recipients", {
        ...NO_STORE,
        body: recipientBody(input),
      });
      if (response.ok && data) return { status: "ok", value: saved<SavedRecipient>(data) };
      return refusal(response.status, error);
    },

    async updateRecipient(_session, id, input) {
      const { data, error, response } = await client.PATCH("/v1/me/recipients/{id}", {
        ...NO_STORE,
        params: { path: { id } },
        body: recipientBody(input),
      });
      if (response.ok && data) return { status: "ok", value: saved<SavedRecipient>(data) };
      return refusal(response.status, error);
    },

    async deleteRecipient(_session, id) {
      const { error, response } = await client.DELETE("/v1/me/recipients/{id}", {
        ...NO_STORE,
        params: { path: { id } },
      });
      if (response.ok) return { status: "ok", value: null };
      return refusal(response.status, error);
    },
  };
}
