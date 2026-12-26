import type { components } from "@fastgo/contract";
import { floorPercent, floorStarsAverage, normalizePhone } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import type { ApiClient } from "./api";
import { NUMBER_LOCALE } from "./orders-report";
import {
  zoneRefusals,
  type DriverPlanning,
  type HoursProblems,
  type WeeklyShift,
} from "./planning";

// 26c-6 BO-11 DR19 DR20 DR27 R302: the reads and writes of the drivers screens (A12 list, A13 profile), mapped to what a screen does with them.
// A cut or a timeout on a read is `unavailable` (on a write it is `unsure`); a 401 asks the session to read again; a 403 is the no-access page (reads) or a message (writes).

export type DriverItem = components["schemas"]["DriverListItem"];
export type DriverProfile = components["schemas"]["DriverProfile"];
export type DriverProfileChange = components["schemas"]["DriverProfileChange"];
export type Zone = components["schemas"]["ZoneStaff"];
export type Device = components["schemas"]["Device"];
export type PaperState = components["schemas"]["PaperState"];
export type VehicleKind = components["schemas"]["VehicleKind"];
export type PaperKind = components["schemas"]["DriverPaperKind"];
export type DriverPerformance = components["schemas"]["DriverPerformance"];
export type DriverCash = components["schemas"]["DriverCash"];
export type DriverRatings = components["schemas"]["DriverRatings"];
export type DriverRating = components["schemas"]["DriverRating"];

const VEHICLE_RECORD: Record<VehicleKind, true> = {
  scooter: true,
  moto: true,
  voiture: true,
  utilitaire_leger: true,
};
/** GOFAST's list (reponses-gofast.md). A new kind in the contract fails the typecheck above. */
export const VEHICLE_KINDS = Object.keys(VEHICLE_RECORD) as VehicleKind[];

const PAPER_RECORD: Record<PaperState, true> = { ok: true, expired: true, missing: true };
/** R302: only `ok` lets a driver be assigned. The state comes from the API: no date is compared in the browser. */
export const PAPER_STATES = Object.keys(PAPER_RECORD) as PaperState[];
export const PLATFORMS = ["android", "ios"] as const;

export type Failure = { status: "unauthorized" | "forbidden" | "unavailable" };
const failure = (code: number): Failure["status"] =>
  code === 401 ? "unauthorized" : code === 403 ? "forbidden" : "unavailable";

const PAPER_KIND_RECORD: Record<PaperKind, true> = {
  licence: true,
  insurance: true,
  inspection: true,
};
/** The papers with an end date, in the order the screens show them. */
export const PAPER_KINDS = Object.keys(PAPER_KIND_RECORD) as PaperKind[];

export type PaperStatus = { kind: PaperState } | { kind: "ends"; days: number };

/**
 * What one badge says (BO-11). The state comes from `papers`; a paper still `ok` that is in `renewals` ends in `days_left` days (0 is today).
 * No date is compared in the browser.
 */
export function paperStatus(
  item: Pick<DriverItem, "papers" | "renewals">,
  paper: PaperKind,
): PaperStatus {
  const state = item.papers[paper];
  const renewal = state === "ok" ? item.renewals.find((r) => r.paper === paper) : undefined;
  return renewal ? { kind: "ends", days: renewal.days_left } : { kind: state };
}

export { floorPercent };

export const formatPercent = (percent: number, locale: Locale): string =>
  new Intl.NumberFormat(NUMBER_LOCALE[locale], { style: "percent" }).format(percent / 100);

/** ESP-07: the average note with one decimal, rounded down like the rates. Null when nobody rated. */
export const formatStarsAverage = (
  starsTotal: number,
  ratings: number,
  locale: Locale,
): string | null => {
  const average = floorStarsAverage(starsTotal, ratings);
  return average === null
    ? null
    : new Intl.NumberFormat(NUMBER_LOCALE[locale], {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }).format(average);
};

/** How full the meter of a ceiling is, 0 to 100 (R701). */
export const meterPercent = (held: number, ceiling: number): number =>
  held <= 0 ? 0 : Math.min(100, floorPercent(held, ceiling) ?? 100);

/** A driver whose insurance or inspection is not `ok` cannot be assigned (R302). The licence never blocks. */
export const isBlocked = (item: Pick<DriverItem, "papers">): boolean =>
  item.papers.insurance !== "ok" || item.papers.inspection !== "ok";

/** The name and governorate of a zone in the language of the screen (GET /v1/zones carries fr, ar and en). The screen joins them with the catalog (`backoffice.drivers.zone`). */
export function zoneParts(zone: Zone, locale: Locale): { name: string; governorate: string } {
  return locale === "ar"
    ? { name: zone.name_ar, governorate: zone.governorate_ar }
    : locale === "en"
      ? { name: zone.name_en, governorate: zone.governorate_en }
      : { name: zone.name, governorate: zone.governorate };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 100;
/** Staff lists are small; a runaway cursor loop stops here and the read is `unavailable` rather than silently partial. */
const MAX_PAGES = 50;

type PageRead<T> = {
  ok: boolean;
  status: number;
  page?: { items: T[]; next_cursor: string | null };
};

/** Every page of a cursor list, or the failure of the first page that failed. A runaway cursor is `unavailable`, never a partial list. */
export async function readAll<T>(
  get: (cursor: string | null) => Promise<PageRead<T>>,
): Promise<{ items: T[] } | Failure> {
  const items: T[] = [];
  let cursor: string | null = null;
  for (let n = 0; n < MAX_PAGES; n++) {
    const read: PageRead<T> = await get(cursor);
    if (!read.ok || !read.page) return { status: failure(read.status) };
    items.push(...read.page.items);
    if (read.page.next_cursor === null) return { items };
    cursor = read.page.next_cursor;
  }
  return { status: "unavailable" };
}

export type DriversAnswer =
  | { status: "ok"; items: DriverItem[]; nextCursor: string | null; renewalsTotal: number }
  | { status: "rejected" }
  | Failure;

/** GET /v1/drivers, one page (`closed`: only the closed accesses, else only the open ones). A 400 is a stale cursor: the screen starts again from the first page. */
export async function fetchDrivers(
  client: ApiClient,
  cursor: string | null,
  closed = false,
): Promise<DriversAnswer> {
  try {
    const { data, response } = await client.GET("/v1/drivers", {
      params: {
        query: { limit: 20, ...(cursor ? { cursor } : {}), ...(closed ? { closed: true } : {}) },
      },
    });
    if (response.ok && data)
      return {
        status: "ok",
        items: data.items,
        nextCursor: data.next_cursor,
        renewalsTotal: data.renewals_total,
      };
    if (response.status === 400) return { status: "rejected" };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export type DriverAnswer =
  { status: "ok"; item: DriverItem; profile: DriverProfile } | { status: "notFound" } | Failure;

/**
 * One driver: GET /v1/drivers/{id} (name, phone, duty and the state of the papers, DR19) and GET /v1/drivers/{id}/profile (what the form
 * edits), read together. A 404 on either is `notFound`; any other failure of either is the failure of the read.
 */
export async function fetchDriver(client: ApiClient, id: string): Promise<DriverAnswer> {
  if (!UUID.test(id)) return { status: "notFound" };
  try {
    const params = { params: { path: { id } } };
    const [row, prof] = await Promise.all([
      client.GET("/v1/drivers/{id}", params),
      client.GET("/v1/drivers/{id}/profile", params),
    ]);
    if (row.response.status === 401 || prof.response.status === 401)
      return { status: "unauthorized" };
    if (row.response.status === 404 || prof.response.status === 404) return { status: "notFound" };
    if (!row.response.ok || !row.data) return { status: failure(row.response.status) };
    if (!prof.response.ok || !prof.data) return { status: failure(prof.response.status) };
    return { status: "ok", item: row.data, profile: prof.data };
  } catch {
    return { status: "unavailable" };
  }
}

export type OwnAnswer<T> = { status: "ok"; data: T } | Failure;

/** A part of A13 read on its own: its failure is said on its card and the rest of the page stays. */
async function readOwn<T>(
  get: () => Promise<{ data?: T; response: Response }>,
): Promise<OwnAnswer<T>> {
  try {
    const { data, response } = await get();
    return response.ok && data ? { status: "ok", data } : { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** GET /v1/drivers/{id}/performance (DR19): the counts of the last 30 days. */
export const fetchDriverPerformance = (client: ApiClient, id: string) =>
  readOwn<DriverPerformance>(() =>
    client.GET("/v1/drivers/{id}/performance", { params: { path: { id } } }),
  );

/** GET /v1/drivers/{id}/cash (DR27: not Admin, the screen does not ask): cash held, handover time and gaps. */
export const fetchDriverCash = (client: ApiClient, id: string) =>
  readOwn<DriverCash>(() => client.GET("/v1/drivers/{id}/cash", { params: { path: { id } } }));

/** GET /v1/drivers/{id}/ratings (DR19, ESP-07): the latest ratings of the last 30 days, newest first. */
export const fetchDriverRatings = (client: ApiClient, id: string) =>
  readOwn<DriverRatings>(() =>
    client.GET("/v1/drivers/{id}/ratings", { params: { path: { id } } }),
  );

/** GET /v1/drivers/{id}/planning (DR19, LIV-11): the weekly hours and the next 14 days. */
export const fetchDriverPlanning = (client: ApiClient, id: string) =>
  readOwn<DriverPlanning>(() =>
    client.GET("/v1/drivers/{id}/planning", { params: { path: { id } } }),
  );

export type WeeklyHoursAnswer =
  | { status: "ok"; planning: DriverPlanning }
  | { status: "unauthorized" | "forbidden" | "notFound" | "busy" | "unavailable" | "unsure" }
  | { status: "accessClosed" }
  /** `days` is empty when the refusal names no weekday: the dialog says it for the whole form. */
  | { status: "refused"; days: HoursProblems };

/** PUT /v1/drivers/{id}/weekly-hours (LIV-11): the whole week. Replay by state: no key, the same week can be sent again. */
export async function setWeeklyHours(
  client: ApiClient,
  id: string,
  shifts: WeeklyShift[],
): Promise<WeeklyHoursAnswer> {
  try {
    const { data, error, response } = await client.PUT("/v1/drivers/{id}/weekly-hours", {
      params: { path: { id } },
      body: { shifts },
    });
    if (response.ok && data) return { status: "ok", planning: data };
    if (response.status === 400 || response.status === 422) {
      const fields = (error as ErrorBody)?.error?.fields ?? [];
      return { status: "refused", days: zoneRefusals(fields, shifts) };
    }
    if (response.status === 404) return { status: "notFound" };
    if (response.status === 409 && isBusy(error)) return { status: "busy" };
    if (response.status === 409 && isClosed(error)) return { status: "accessClosed" };
    return { status: writeFailure(response.status) };
  } catch {
    return { status: "unsure" };
  }
}

export type AllDriversAnswer = { status: "ok"; drivers: DriverItem[] } | Failure;

/** GET /v1/drivers, every page: the choice of the driver of a vehicle (GES-03). */
export async function fetchAllDrivers(client: ApiClient): Promise<AllDriversAnswer> {
  try {
    const all = await readAll<DriverItem>(async (cursor) => {
      const { data, response } = await client.GET("/v1/drivers", {
        params: { query: { limit: PAGE, ...(cursor ? { cursor } : {}) } },
      });
      return { ok: response.ok, status: response.status, page: data };
    });
    return "items" in all ? { status: "ok", drivers: all.items } : all;
  } catch {
    return { status: "unavailable" };
  }
}

export type ZonesAnswer = { status: "ok"; zones: Zone[] } | Failure;

/** GET /v1/zones, every page (active and switched-off zones). */
export async function fetchZones(client: ApiClient): Promise<ZonesAnswer> {
  try {
    const all = await readAll<Zone>(async (cursor) => {
      const { data, response } = await client.GET("/v1/zones", {
        params: { query: { limit: PAGE, ...(cursor ? { cursor } : {}) } },
      });
      return { ok: response.ok, status: response.status, page: data };
    });
    return "items" in all ? { status: "ok", zones: all.items } : all;
  } catch {
    return { status: "unavailable" };
  }
}

export type DevicesAnswer = { status: "ok"; devices: Device[] } | Failure;

/** GET /v1/devices?driver_id=, every page: the phones of one driver (Logistique and Admin; an unknown id is an empty page, never a 404). */
export async function fetchDevices(client: ApiClient, driverId: string): Promise<DevicesAnswer> {
  try {
    const all = await readAll<Device>(async (cursor) => {
      const { data, response } = await client.GET("/v1/devices", {
        params: { query: { driver_id: driverId, limit: PAGE, ...(cursor ? { cursor } : {}) } },
      });
      return { ok: response.ok, status: response.status, page: data };
    });
    return "items" in all ? { status: "ok", devices: all.items } : all;
  } catch {
    return { status: "unavailable" };
  }
}

const isClosed = (error: unknown): boolean => hasField(error, "driver", "accessClosed");

/** The field names the form can show an error on. The insurance and the inspection are the vehicle's (GES-03, lib/vehicles). */
export const FORM_FIELDS = ["zones", "licence_until"] as const;
export type FormField = (typeof FORM_FIELDS)[number];

/** The profile as the form holds it: the date as typed (`""` is empty). */
export type DriverForm = { zones: string[]; licence: string };

export const formFromProfile = (p: DriverProfile): DriverForm => ({
  zones: [...p.zones],
  licence: p.licence_until ?? "",
});

const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && a.every((id) => b.includes(id));

/**
 * The PATCH body: only what differs from the profile, zones as the WHOLE list (it replaces the previous one). An emptied field is `null`.
 * `null` when nothing changed: the screen says so and sends nothing (the body would be refused, `minProperties: 1`).
 * `unsure`: the fields of a save whose answer never came. The server may hold them already, so they are sent whatever the form says now,
 * also when the old value was put back.
 */
export function patchBody(
  profile: DriverProfile,
  form: DriverForm,
  unsure: ReadonlySet<string> = new Set(),
): DriverProfileChange | null {
  const body: DriverProfileChange = {};
  if (!sameSet(profile.zones, form.zones) || unsure.has("zones")) body.zones = [...form.zones];
  const licence = form.licence === "" ? null : form.licence;
  if (licence !== profile.licence_until || unsure.has("licence_until"))
    body.licence_until = licence;
  return Object.keys(body).length === 0 ? null : body;
}

/** A write that was refused or did not happen. `invalid` carries the fields the 400 names (any other name is `form`). */
export type WriteFailure =
  | { status: "unauthorized" | "forbidden" | "notFound" | "busy" | "unavailable" | "unsure" }
  | { status: "invalid"; fields: (FormField | "form")[] };

type ErrorBody = { error?: { fields?: { name: string; reason: string }[] } } | undefined;
const isBusy = (error: unknown): boolean =>
  ((error as ErrorBody)?.error?.fields ?? []).some(
    (f) => f.name === "request" && f.reason === "busy",
  );

/**
 * `unsure`: the request may have reached the server and been applied (a cut after the send, a 502 or 504 from the gateway). Not the same as
 * `unavailable` (a refusal that wrote nothing). Both writes replay by state, so sending again is safe.
 */
const GATEWAY = new Set([502, 504]);
const writeFailure = (code: number): Exclude<WriteFailure["status"], "invalid"> =>
  GATEWAY.has(code) ? "unsure" : failure(code);

export type UpdateAnswer =
  { status: "ok"; profile: DriverProfile } | { status: "accessClosed" } | WriteFailure;

/**
 * PATCH /v1/drivers/{id}/profile. Replay by state (x-replay: state): no Idempotency-Key, the same body can be sent again. A 409 `busy`
 * wrote nothing: the screen offers to send the same body again.
 */
export async function updateProfile(
  client: ApiClient,
  id: string,
  body: DriverProfileChange,
): Promise<UpdateAnswer> {
  try {
    const { data, error, response } = await client.PATCH("/v1/drivers/{id}/profile", {
      params: { path: { id } },
      body,
    });
    if (response.ok && data) return { status: "ok", profile: data };
    if (response.status === 400) {
      const names = ((error as ErrorBody)?.error?.fields ?? []).map((f) => f.name);
      const fields = [
        ...new Set(
          (names.length === 0 ? ["form"] : names).map((n) =>
            (FORM_FIELDS as readonly string[]).includes(n) ? (n as FormField) : ("form" as const),
          ),
        ),
      ];
      return { status: "invalid", fields };
    }
    if (response.status === 404) return { status: "notFound" };
    if (response.status === 409 && isBusy(error)) return { status: "busy" };
    if (response.status === 409 && isClosed(error)) return { status: "accessClosed" };
    return { status: writeFailure(response.status) };
  } catch {
    // A thrown fetch: the request may have been sent and applied. We cannot tell, so it is `unsure`.
    return { status: "unsure" };
  }
}

export type RevokeAnswer = { status: "ok" } | WriteFailure;

/**
 * DELETE /v1/devices/{id} (DR20). Replay by state: a phone already removed answers 204 again. A 404 is a phone that does not exist (any
 * more): the screen refreshes its list. Revoking puts the driver off duty (Helmi, 14 Dec 2026).
 */
export async function revokeDevice(client: ApiClient, id: string): Promise<RevokeAnswer> {
  try {
    const { error, response } = await client.DELETE("/v1/devices/{id}", {
      params: { path: { id } },
    });
    if (response.ok) return { status: "ok" };
    if (response.status === 404) return { status: "notFound" };
    if (response.status === 409 && isBusy(error)) return { status: "busy" };
    return { status: writeFailure(response.status) };
  } catch {
    // A thrown fetch: the request may have been sent and applied. We cannot tell, so it is `unsure`.
    return { status: "unsure" };
  }
}

export type DriverCreate = components["schemas"]["DriverCreate"];

/** What the two phone writes (create a driver, open the registration) refuse alike. `tooMany` carries the wait the API asks for. */
type PlainRefusal = "phoneTaken" | "unauthorized" | "forbidden" | "busy" | "unavailable" | "unsure";
export type PhoneRefusal =
  | { [S in PlainRefusal]: { status: S } }[PlainRefusal]
  | { status: "tooMany"; seconds: number }
  | { status: "invalid"; fields: ("name" | "phone" | "form")[] };

export type CreateAnswer = { status: "ok"; driver: DriverItem } | PhoneRefusal;
export type RegistrationAnswer =
  | { status: "ok"; driver: DriverItem }
  | { status: "notFound" }
  | { status: "activePhone" }
  | { status: "accessClosed" }
  | PhoneRefusal;

/** The form of a new driver, checked: the name trimmed, the phone as the API takes it (+216 and 8 digits). */
export function newDriverOf(
  name: string,
  phone: string,
): { body: DriverCreate } | { problems: { name: boolean; phone: boolean } } {
  const clean = name.trim();
  const number = normalizePhone(phone);
  return clean === "" || number === null
    ? { problems: { name: clean === "", phone: number === null } }
    : { body: { name: clean, phone: number } };
}

const hasField = (error: unknown, name: string, reason: string): boolean =>
  ((error as ErrorBody)?.error?.fields ?? []).some((f) => f.name === name && f.reason === reason);

/** The refusals of a write that makes or changes a driver account (also the acceptance of an application, BO-11). */
export function phoneRefusal(response: Response, error: unknown): PhoneRefusal {
  if (response.status === 400) {
    const names = ((error as ErrorBody)?.error?.fields ?? []).map((f) => f.name);
    const fields = (names.length === 0 ? ["form"] : names).map((n) =>
      n === "name" || n === "phone" ? n : ("form" as const),
    );
    return { status: "invalid", fields: [...new Set(fields)] };
  }
  if (response.status === 422 && hasField(error, "phone", "phoneTaken"))
    return { status: "phoneTaken" };
  if (response.status === 429) {
    const seconds = Number.parseInt(response.headers.get("Retry-After") ?? "", 10);
    // As sign-in does: a minute when the header is missing or unreadable.
    return { status: "tooMany", seconds: Number.isFinite(seconds) ? Math.max(1, seconds) : 60 };
  }
  if (response.status === 409 && isBusy(error)) return { status: "busy" };
  return { status: GATEWAY.has(response.status) ? "unsure" : failure(response.status) };
}

/**
 * POST /v1/drivers (DR19). Not replayed: after `unsure` the driver may exist, and a second send would answer `phoneTaken`. The screen says to
 * look in the list first.
 */
export async function createDriver(client: ApiClient, body: DriverCreate): Promise<CreateAnswer> {
  try {
    const { data, error, response } = await client.POST("/v1/drivers", { body });
    if (response.ok && data) return { status: "ok", driver: data };
    return phoneRefusal(response, error);
  } catch {
    return { status: "unsure" };
  }
}

/** POST /v1/drivers/{id}/phone-registration (DR19, LIV-01). Replay by state: sending again starts the registration again. */
export async function openPhoneRegistration(
  client: ApiClient,
  id: string,
  phone: string,
): Promise<RegistrationAnswer> {
  try {
    const { data, error, response } = await client.POST("/v1/drivers/{id}/phone-registration", {
      params: { path: { id } },
      body: { phone },
    });
    if (response.ok && data) return { status: "ok", driver: data };
    if (response.status === 404) return { status: "notFound" };
    if (response.status === 409 && hasField(error, "phone", "activePhone"))
      return { status: "activePhone" };
    if (response.status === 409 && isClosed(error)) return { status: "accessClosed" };
    return phoneRefusal(response, error);
  } catch {
    return { status: "unsure" };
  }
}

// ZB3 BO-11 DR19: the end of a driver. Every write replays by state: no key, the same call can be sent again after a lost answer.

export type CloseReason = "openMission" | "parcelsHeld" | "openCashSession";
/** The order the screen lists them in. */
const CLOSE_REASONS: CloseReason[] = ["openMission", "parcelsHeld", "openCashSession"];

export type DriverWriteFailure = {
  status: "unauthorized" | "forbidden" | "notFound" | "busy" | "unavailable" | "unsure";
};
export type DriverWriteAnswer = { status: "ok"; driver: DriverItem } | DriverWriteFailure;

type Rejected = { status: "rejected"; code: number; error: unknown };

async function writeDriver(
  call: () => Promise<{ data?: DriverItem; error?: unknown; response: Response }>,
): Promise<DriverWriteAnswer | Rejected> {
  try {
    const { data, error, response } = await call();
    if (response.ok && data) return { status: "ok", driver: data };
    if (response.status === 404) return { status: "notFound" };
    if (response.status === 409 && isBusy(error)) return { status: "busy" };
    if (response.status === 400 || response.status === 409)
      return { status: "rejected", code: response.status, error };
    return { status: writeFailure(response.status) };
  } catch {
    // The request may have been sent and applied. We cannot tell, so it is `unsure`.
    return { status: "unsure" };
  }
}

/** A 400 or 409 that the write has no word for: nothing was written. */
const plain = (answer: DriverWriteAnswer | Rejected): DriverWriteAnswer =>
  answer.status === "rejected" ? { status: "unavailable" } : answer;

export type RenameAnswer = DriverWriteAnswer | { status: "invalid" | "accessClosed" };

/** PATCH /v1/drivers/{id}: the name. */
export async function renameDriver(
  client: ApiClient,
  id: string,
  name: string,
): Promise<RenameAnswer> {
  const answer = await writeDriver(() =>
    client.PATCH("/v1/drivers/{id}", { params: { path: { id } }, body: { name } }),
  );
  if (answer.status === "rejected") {
    if (answer.code === 400) return { status: "invalid" };
    if (isClosed(answer.error)) return { status: "accessClosed" };
  }
  return plain(answer);
}

/** DELETE /v1/drivers/{id}/phone-registration: it can be opened again. */
export const cancelPhoneRegistration = async (
  client: ApiClient,
  id: string,
): Promise<DriverWriteAnswer> =>
  plain(
    await writeDriver(() =>
      client.DELETE("/v1/drivers/{id}/phone-registration", { params: { path: { id } } }),
    ),
  );

export type CloseAnswer = DriverWriteAnswer | { status: "refused"; reasons: CloseReason[] };

/** POST /v1/drivers/{id}/close. A 409 names everything that still holds the driver, one field per reason. */
export async function closeAccess(client: ApiClient, id: string): Promise<CloseAnswer> {
  const answer = await writeDriver(() =>
    client.POST("/v1/drivers/{id}/close", { params: { path: { id } } }),
  );
  if (answer.status === "rejected") {
    const reasons = CLOSE_REASONS.filter((r) => hasField(answer.error, "driver", r));
    if (reasons.length > 0) return { status: "refused", reasons };
  }
  return plain(answer);
}

export type CloseUnreachableAnswer = DriverWriteAnswer | { status: "workChanged" | "invalid" };

/** WA5, DR19: POST /v1/drivers/{id}/close-unreachable. Replays by state, as `close` does. */
export async function closeUnreachableAccess(
  client: ApiClient,
  id: string,
  reason: string,
): Promise<CloseUnreachableAnswer> {
  const answer = await writeDriver(() =>
    client.POST("/v1/drivers/{id}/close-unreachable", {
      params: { path: { id } },
      body: { reason: reason.trim() },
    }),
  );
  if (answer.status === "rejected") {
    if (answer.code === 400) return { status: "invalid" };
    if (hasField(answer.error, "driver", "workChanged")) return { status: "workChanged" };
  }
  return plain(answer);
}

/** POST /v1/drivers/{id}/reopen. */
export const reopenAccess = async (client: ApiClient, id: string): Promise<DriverWriteAnswer> =>
  plain(
    await writeDriver(() => client.POST("/v1/drivers/{id}/reopen", { params: { path: { id } } })),
  );
