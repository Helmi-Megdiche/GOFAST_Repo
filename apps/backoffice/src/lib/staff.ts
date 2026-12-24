import type { components } from "@fastgo/contract";
import { rightOf } from "@fastgo/domain";
import { failureOf, listAnswer, readOne, type Failure, type ListAnswer } from "./answers";
import type { OneAnswer } from "./answers";
import type { ApiClient } from "./api";
import { dayNumber } from "./dates";
import type { ShellRole } from "./nav";
import { tunisToUtc } from "./tunis-time";

// GES-06 (DR36, screen A26): the reads and writes of the HR files, leave and clocking, mapped to what a screen does with them. The API
// checks every right and rule again.

type Schemas = components["schemas"];
export type StaffFile = Schemas["StaffFile"];
export type StaffFileCreate = Schemas["StaffFileCreate"];
export type StaffFileChange = Schemas["StaffFileChange"];
export type StaffFileAccount = Schemas["StaffFileAccount"];
export type StaffFileStatus = Schemas["StaffFileStatus"];
export type StaffLeave = Schemas["StaffLeave"];
export type StaffLeaveCreate = Schemas["StaffLeaveCreate"];
export type StaffLeaveKind = Schemas["StaffLeaveKind"];
export type StaffLeaveStatus = Schemas["StaffLeaveStatus"];
export type LeaveDecision = Schemas["StaffLeaveChange"]["status"];
export type StaffShift = Schemas["StaffShift"];
export type StaffShiftCreate = Schemas["StaffShiftCreate"];
export type StaffHoursRow = Schemas["StaffHoursRow"];

/** DR36: Direction and RH read, RH alone writes. Admin and operations have nothing here. */
export const readsHr = (role: ShellRole): boolean => role === "hr" || rightOf(role, "DR36") !== "–";
export const writesHr = (role: ShellRole): boolean => role === "hr";

export const FILE_STATUSES = [
  "employee",
  "independent",
] as const satisfies readonly StaffFileStatus[];
export const LEAVE_KINDS = [
  "paid",
  "sick",
  "unpaid",
  "other",
] as const satisfies readonly StaffLeaveKind[];
export const LEAVE_MAX_DAYS = 366;

export const HR_TABS = ["employes", "conges", "pointage"] as const;
export type HrTab = (typeof HR_TABS)[number];
export const parseHrTab = (value: string | null): HrTab =>
  HR_TABS.find((tab) => tab === value) ?? "employes";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The person of the clockings in the address: an id, never a name. */
export const parsePerson = (value: string | null): string | null =>
  value && UUID.test(value) ? value : null;

/** The address of a tab. Only the clockings have more: the month and one person's id. */
export function hrSearch(tab: HrTab, month?: string, person?: string | null): string {
  const search = new URLSearchParams({ onglet: tab });
  if (tab === "pointage" && month) search.set("mois", month);
  if (tab === "pointage" && person) search.set("personne", person);
  return search.toString();
}

/** What the buttons of a leave offer: a final state offers nothing. */
export const leaveMoves = (status: StaffLeaveStatus): LeaveDecision[] =>
  status === "requested"
    ? ["approved", "refused", "canceled"]
    : status === "approved"
      ? ["canceled"]
      : [];

// ---- Reads --------------------------------------------------------------------------------------------------------------------------

export type StaffFilesAnswer =
  | { status: "ok"; items: StaffFile[]; nextCursor: string | null; leavesRequested: number }
  | { status: "rejected" }
  | Failure;

export async function fetchStaffFiles(
  client: ApiClient,
  query: { q?: string; present?: boolean; limit?: number },
  cursor: string | null = null,
): Promise<StaffFilesAnswer> {
  try {
    const { data, response } = await client.GET("/v1/staff-files", {
      params: { query: { limit: 20, ...query, ...(cursor ? { cursor } : {}) } },
    });
    if (response.ok && data)
      return {
        status: "ok",
        items: data.items,
        nextCursor: data.next_cursor,
        leavesRequested: data.leaves_requested,
      };
    if (response.status === 400) return { status: "rejected" };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export const fetchStaffFile = (client: ApiClient, id: string): Promise<OneAnswer<StaffFile>> =>
  readOne(() => client.GET("/v1/staff-files/{id}", { params: { path: { id } } }));

async function list<T>(
  send: () => Promise<{
    data?: { items: T[]; next_cursor: string | null };
    response: Response;
  }>,
): Promise<ListAnswer<T>> {
  try {
    const { data, response } = await send();
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

export const fetchLeaves = (
  client: ApiClient,
  query: { staff_file_id?: string; status?: StaffLeaveStatus[] },
  cursor?: string,
) =>
  list<StaffLeave>(() =>
    client.GET("/v1/staff-leaves", {
      params: { query: cursor ? { ...query, cursor } : query },
      querySerializer: { array: { style: "form", explode: true } },
    }),
  );

export const fetchShifts = (
  client: ApiClient,
  query: { from: string; to: string; staff_file_id?: string; open?: boolean },
  cursor?: string,
) =>
  list<StaffShift>(() =>
    client.GET("/v1/staff-shifts", { params: { query: cursor ? { ...query, cursor } : query } }),
  );

export type ItemsAnswer<T> = { status: "ok"; items: T[] } | Failure;

async function items<T>(
  send: () => Promise<{ data?: { items: T[] }; response: Response }>,
): Promise<ItemsAnswer<T>> {
  try {
    const { data, response } = await send();
    if (response.ok && data) return { status: "ok", items: data.items };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export const fetchHours = (client: ApiClient, query: { from: string; to: string }) =>
  items<StaffHoursRow>(() => client.GET("/v1/staff-hours", { params: { query } }));

/** The accounts a file can be opened for (hr only). */
export const fetchFileAccounts = (client: ApiClient, q: string) =>
  items<StaffFileAccount>(() =>
    client.GET("/v1/staff-file-accounts", { params: { query: { q } } }),
  );

/** The people a leave or a shift can be recorded for, by name. */
export const fetchPeople = (client: ApiClient, q: string) =>
  items<StaffFile>(() => client.GET("/v1/staff-files", { params: { query: { q, limit: 10 } } }));

// ---- Refusals -----------------------------------------------------------------------------------------------------------------------

export type StaffField =
  | "full_name"
  | "account_id"
  | "job"
  | "status"
  | "hired_on"
  | "left_on"
  | "staff_file_id"
  | "kind"
  | "first_day"
  | "last_day"
  | "note"
  | "started_at"
  | "ended_at"
  // Fields of the shift forms that the API does not know: the day and the end day of `started_at` and `ended_at`.
  | "day"
  | "end_day";

/** What is said under a field: the key under `backoffice.hr.errors`. */
export type StaffError =
  | "nameMissing"
  | "name"
  | "sameFile"
  | "accountNotFound"
  | "accountHasFile"
  | "accountUnchosen"
  | "job"
  | "statusMissing"
  | "status"
  | "dateMissing"
  | "date"
  | "dateIncomplete"
  | "leftBeforeHired"
  | "entriesOutside"
  | "personMissing"
  | "staffNotFound"
  | "kindMissing"
  | "kind"
  | "beforeHired"
  | "afterLeft"
  | "leaveOverlap"
  | "leaveBackwards"
  | "leaveTooLong"
  | "note"
  | "alreadyDecided"
  | "timeMissing"
  | "time"
  | "endNotAfter"
  | "future"
  | "shiftTooLong"
  | "shiftOutside"
  | "shiftOverlap"
  | "alreadyEnded";
export type StaffErrors = Partial<Record<StaffField, StaffError>>;

/** The reasons of a 422 or a 409. */
const REASONS: Partial<Record<string, StaffError>> = {
  "full_name:sameFile": "sameFile",
  "account_id:accountNotFound": "accountNotFound",
  "account_id:accountHasFile": "accountHasFile",
  "hired_on:entriesOutside": "entriesOutside",
  "left_on:entriesOutside": "entriesOutside",
  "staff_file_id:staffNotFound": "staffNotFound",
  "first_day:outsideEmployment": "beforeHired",
  "last_day:outsideEmployment": "afterLeft",
  "first_day:leaveOverlap": "leaveOverlap",
  "status:alreadyDecided": "alreadyDecided",
  "started_at:future": "future",
  "ended_at:future": "future",
  "started_at:outsideEmployment": "shiftOutside",
  "ended_at:tooLong": "shiftTooLong",
  "started_at:shiftOverlap": "shiftOverlap",
  "ended_at:shiftOverlap": "shiftOverlap",
  "ended_at:alreadyEnded": "alreadyEnded",
};

/** What a 400 says on each field. */
const INVALID: Partial<Record<string, StaffError>> = {
  full_name: "name",
  account_id: "accountNotFound",
  job: "job",
  status: "status",
  hired_on: "date",
  left_on: "leftBeforeHired",
  staff_file_id: "staffNotFound",
  kind: "kind",
  first_day: "date",
  last_day: "leaveBackwards",
  note: "note",
  started_at: "time",
  ended_at: "endNotAfter",
};

export type WriteAnswer<T> =
  | { status: "ok"; item: T }
  /** Refused with nothing written: `errors` under their fields, `form` for anything else the answer names. */
  | { status: "refused"; errors: StaffErrors; form: boolean }
  | { status: "unauthorized" | "forbidden" | "notFound" | "busy" | "unavailable" | "unsure" };

type ErrorBody = { error?: { fields?: { name: string; reason: string }[] } } | undefined;

export function staffRefusal(
  status: number,
  body: unknown,
): Exclude<WriteAnswer<never>, { status: "ok" }> {
  const fields = (body as ErrorBody)?.error?.fields ?? [];
  if (status === 409 && fields.some((f) => f.name === "request" && f.reason === "busy"))
    return { status: "busy" };
  if (status === 400 || status === 409 || status === 422) {
    const errors: StaffErrors = {};
    let form = fields.length === 0;
    for (const { name, reason } of fields) {
      const error = status === 400 ? INVALID[name] : REASONS[`${name}:${reason}`];
      if (error) errors[name as StaffField] = error;
      else form = true;
    }
    return { status: "refused", errors, form };
  }
  if (status === 404) return { status: "notFound" };
  // A cut at the gateway: the write may have been applied.
  if (status === 502 || status === 504) return { status: "unsure" };
  return { status: failureOf(status) };
}

// ---- Writes -------------------------------------------------------------------------------------------------------------------------

async function write<T>(
  send: () => Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<WriteAnswer<T>> {
  try {
    const { data, error, response } = await send();
    // A 204 has no body.
    if (response.ok && (data !== undefined || response.status === 204))
      return { status: "ok", item: data as T };
    return staffRefusal(response.status, error);
  } catch {
    return { status: "unsure" };
  }
}

export const createStaffFile = (client: ApiClient, body: StaffFileCreate) =>
  write<StaffFile>(() => client.POST("/v1/staff-files", { body }));
export const updateStaffFile = (client: ApiClient, id: string, body: StaffFileChange) =>
  write<StaffFile>(() => client.PATCH("/v1/staff-files/{id}", { params: { path: { id } }, body }));
export const createLeave = (client: ApiClient, body: StaffLeaveCreate) =>
  write<StaffLeave>(() => client.POST("/v1/staff-leaves", { body }));
export const decideLeave = (client: ApiClient, id: string, status: LeaveDecision) =>
  write<StaffLeave>(() =>
    client.PATCH("/v1/staff-leaves/{id}", { params: { path: { id } }, body: { status } }),
  );
export const createShift = (client: ApiClient, body: StaffShiftCreate) =>
  write<StaffShift>(() => client.POST("/v1/staff-shifts", { body }));
export const endShift = (client: ApiClient, id: string, ended_at: string) =>
  write<StaffShift>(() =>
    client.PATCH("/v1/staff-shifts/{id}", { params: { path: { id } }, body: { ended_at } }),
  );
export const removeShift = (client: ApiClient, id: string) =>
  write<undefined>(() => client.DELETE("/v1/staff-shifts/{id}", { params: { path: { id } } }));

// ---- Forms: the fields as typed (`""` is empty) -------------------------------------------------------------------------------------

export type FileForm = {
  name: string;
  account: StaffFileAccount | null;
  /** The text of the account search: without a chosen account it would be lost. */
  accountText: string;
  job: string;
  status: StaffFileStatus | "";
  hiredOn: string;
  leftOn: string;
};

export const EMPTY_FILE: FileForm = {
  name: "",
  account: null,
  accountText: "",
  job: "",
  status: "",
  hiredOn: "",
  leftOn: "",
};

export const formFromFile = (file: StaffFile): FileForm => ({
  name: file.full_name,
  account: file.account,
  accountText: file.account?.name ?? "",
  job: file.job ?? "",
  status: file.status,
  hiredOn: file.hired_on,
  leftOn: file.left_on ?? "",
});

/**
 * The form once the file it is compared with moves from `seen` to `next`: a field this person did not touch takes the value of `next`, so
 * a change made by somebody else is never sent back. Touched: it differs from `seen`, or it did in `lost`, the form of a save whose answer
 * never came (the old value may have been typed back since).
 */
export function movedForm(form: FileForm, lost: FileForm, seen: StaffFile, next: StaffFile) {
  const before = formFromFile(seen);
  const now = formFromFile(next);
  const touched = (same: (a: FileForm, b: FileForm) => boolean): boolean =>
    !same(form, before) || !same(lost, before);
  const moved = { ...form };
  // As they are stored: a space typed at the end is no edit.
  if (!touched((a, b) => nameAsStored(a.name) === nameAsStored(b.name))) moved.name = now.name;
  if (!touched((a, b) => a.job.trim() === b.job.trim())) moved.job = now.job;
  for (const key of ["hiredOn", "leftOn"] as const)
    if (!touched((a, b) => a[key] === b[key])) moved[key] = now[key];
  if (!touched((a, b) => a.status === b.status)) moved.status = now.status;
  if (!touched((a, b) => a.account?.id === b.account?.id && a.accountText === b.accountText)) {
    moved.account = now.account;
    moved.accountText = now.accountText;
  }
  return moved;
}

/** A name as the API stores it: trimmed, single spaces. */
const nameAsStored = (name: string): string => name.trim().replace(/\s+/g, " ");

function fileErrors(form: FileForm): StaffErrors {
  const errors: StaffErrors = {};
  if (form.name.trim() === "") errors.full_name = "nameMissing";
  if (form.account === null && form.accountText.trim() !== "")
    errors.account_id = "accountUnchosen";
  if (form.status === "") errors.status = "statusMissing";
  if (form.hiredOn === "") errors.hired_on = "dateMissing";
  else if (form.leftOn !== "" && form.leftOn < form.hiredOn) errors.left_on = "leftBeforeHired";
  return errors;
}

const has = (errors: StaffErrors) => Object.keys(errors).length > 0;

export function fileBody(form: FileForm): { body: StaffFileCreate } | { errors: StaffErrors } {
  const errors = fileErrors({ ...form, leftOn: "" });
  if (has(errors) || form.status === "") return { errors };
  return {
    body: {
      full_name: nameAsStored(form.name),
      account_id: form.account?.id ?? null,
      job: form.job.trim() || null,
      status: form.status,
      hired_on: form.hiredOn,
    },
  };
}

/** The PATCH body: only the fields that differ from the file. `null` when nothing changed (nothing is sent). */
export function fileChange(
  file: StaffFile,
  form: FileForm,
): { body: StaffFileChange | null } | { errors: StaffErrors } {
  const errors = fileErrors(form);
  if (has(errors) || form.status === "") return { errors };
  const body: StaffFileChange = {};
  const name = nameAsStored(form.name);
  if (name !== file.full_name) body.full_name = name;
  const account = form.account?.id ?? null;
  if (account !== (file.account?.id ?? null)) body.account_id = account;
  const job = form.job.trim() || null;
  if (job !== file.job) body.job = job;
  if (form.status !== file.status) body.status = form.status;
  if (form.hiredOn !== file.hired_on) body.hired_on = form.hiredOn;
  const left = form.leftOn || null;
  if (left !== file.left_on) body.left_on = left;
  return { body: Object.keys(body).length === 0 ? null : body };
}

export type LeaveForm = {
  person: string | null;
  kind: StaffLeaveKind | "";
  firstDay: string;
  lastDay: string;
  note: string;
};

export function leaveBody(form: LeaveForm): { body: StaffLeaveCreate } | { errors: StaffErrors } {
  const errors: StaffErrors = {};
  if (form.person === null) errors.staff_file_id = "personMissing";
  if (form.kind === "") errors.kind = "kindMissing";
  const first = dayNumber(form.firstDay);
  const last = dayNumber(form.lastDay);
  if (first === null) errors.first_day = "dateMissing";
  if (last === null) errors.last_day = "dateMissing";
  else if (first !== null && last < first) errors.last_day = "leaveBackwards";
  else if (first !== null && last - first + 1 > LEAVE_MAX_DAYS) errors.last_day = "leaveTooLong";
  if (has(errors) || form.person === null || form.kind === "") return { errors };
  return {
    body: {
      staff_file_id: form.person,
      kind: form.kind,
      first_day: form.firstDay,
      last_day: form.lastDay,
      note: form.note.trim() || null,
    },
  };
}

export type ShiftForm = {
  person: string | null;
  day: string;
  start: string;
  /** `""`: the same day. A night shift ends the next one. */
  endDay: string;
  end: string;
};

/** The end of a shift from its day and time, checked against its start: the rest (future, 24 hours) is the API's to say. */
export function shiftEnd(
  startedAt: string,
  day: string,
  time: string,
): { ended_at: string } | { errors: StaffErrors } {
  if (dayNumber(day) === null) return { errors: { end_day: "dateMissing" } };
  const ended = tunisToUtc(day, time);
  if (ended === null) return { errors: { ended_at: "timeMissing" } };
  if (Date.parse(ended) <= Date.parse(startedAt)) return { errors: { ended_at: "endNotAfter" } };
  return { ended_at: ended };
}

export function shiftBody(form: ShiftForm): { body: StaffShiftCreate } | { errors: StaffErrors } {
  const errors: StaffErrors = {};
  if (form.person === null) errors.staff_file_id = "personMissing";
  if (dayNumber(form.day) === null) errors.day = "dateMissing";
  if (form.start === "") errors.started_at = "timeMissing";
  const started = tunisToUtc(form.day, form.start);
  let ended: string | null = null;
  // An end day chosen without a time is not "still at work".
  if (form.end !== "" || (form.endDay !== "" && form.endDay !== form.day)) {
    if (form.end === "") errors.ended_at = "timeMissing";
    else if (started !== null) {
      const made = shiftEnd(started, form.endDay || form.day, form.end);
      if ("errors" in made) Object.assign(errors, made.errors);
      else ended = made.ended_at;
    }
  }
  if (has(errors) || form.person === null || started === null) return { errors };
  return { body: { staff_file_id: form.person, started_at: started, ended_at: ended } };
}
