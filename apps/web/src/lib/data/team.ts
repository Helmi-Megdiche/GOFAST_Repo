import { normalizePhone } from "@fastgo/domain";
import {
  allTeamRows,
  findByEmail,
  findByPhone,
  isClosedSession,
  saveTeamRow,
  teamMember,
  type TeamRow,
} from "./accounts";
import { revokeKeysCreatedBy } from "./api-keys";
import type { Pin } from "../order/map-pin";
import { nextPin, type SavedAddress } from "./address-book";
import { FIXTURE_PICKUP_POINTS } from "./fixtures/pickup-points";
import { readTable, writeRow } from "./mock-db";
import type { Session } from "./session";

/**
 * The mock of the merchant team and pickup points (MER6, PRO-01, PRO-03, EX12): the refusals of
 * /v1/me/team and /v1/me/pickup-points. Every write reads the stored role, never the session's
 * (RV-19).
 */
export type TeamRole = "admin" | "user";

export type TeamMember = {
  /** The person's own account: what `Session.userId` holds for them. */
  accountId: string;
  name: string | null;
  phone: string;
  email: string | null;
  role: TeamRole;
  /** False while an invited person has not chosen a password. */
  passwordSet: boolean;
  joinedAt: string;
};

export type TeamInvite = { name: string; phone: string; email: string | null; role: TeamRole };

/**
 * A pickup point is a saved address: its text and its optional map pin, never a zone (R201). One of a
 * company's points at most is its default (PRO-03, P06).
 */
export type PickupPoint = SavedAddress & { isDefault: boolean };
export type PickupPointInput = Omit<SavedAddress, "id" | "pin"> & { pin?: Pin | null };

export type MerchantResult<T> =
  | { status: "ok"; value: T }
  | { status: "invalid"; fields: string[] }
  | { status: "forbidden" }
  | { status: "notFound" }
  /** 409: the company account is closed. */
  | { status: "closed" }
  /** 409: the company keeps at least one admin. */
  | { status: "lastAdmin" }
  /** 422: the phone or the e-mail already has an account (R101). */
  | { status: "taken"; fields: ("phone" | "email")[] }
  /** 429: the company sent too many invites in the last hour. */
  | { status: "tooMany" }
  /** 409: the idempotency key was used with another content. */
  | { status: "keyReused" }
  /** 422: the company has all the working API keys it may have (PRO-07). */
  | { status: "tooManyKeys" }
  /** 422: a webhook address the server refuses, one already there, or too many of them (PRO-07). */
  | { status: "urlNotAllowed" }
  | { status: "alreadyExists" }
  | { status: "tooManyWebhooks" }
  /** 503: the server cannot make a webhook for now. */
  | { status: "unavailable" };

/** The signed-in person as stored now: null when they are no longer a member. */
export function currentMember(session: Session): TeamRow | null {
  return isClosedSession(session) ? null : teamMember(session.accountId, session.userId);
}

const toMember = (row: TeamRow): TeamMember => ({
  accountId: row.userId,
  name: row.name,
  phone: row.phone,
  email: row.email,
  role: row.role,
  passwordSet: row.passwordSet,
  joinedAt: row.joinedAt,
});

const members = (accountId: string) =>
  allTeamRows().filter((row) => row.accountId === accountId && !row.removed);

export function listTeam(session: Session): TeamMember[] {
  return members(session.accountId).map(toMember);
}

const forbidden = { status: "forbidden" } as const;
const notFound = { status: "notFound" } as const;
const isAdmin = (session: Session) => currentMember(session)?.role === "admin";

export function inviteMember(session: Session, input: TeamInvite): MerchantResult<TeamMember> {
  if (!isAdmin(session)) return forbidden;
  const name = input.name.trim();
  const phone = normalizePhone(input.phone);
  const email = input.email?.trim().toLowerCase() || null;
  if (!name) return { status: "invalid", fields: ["name"] };
  if (!phone) return { status: "invalid", fields: ["phone"] };
  const rows = allTeamRows();
  // A person removed from this company comes back: their row is kept, the name and e-mail sent are ignored.
  const removed = rows.find(
    (row) => row.accountId === session.accountId && row.phone === phone && row.removed,
  );
  if (removed) {
    const back = { ...removed, role: input.role, removed: false };
    saveTeamRow(back);
    return { status: "ok", value: toMember(back) };
  }
  const taken: ("phone" | "email")[] = [];
  if (findByPhone(phone) || rows.some((row) => row.phone === phone)) taken.push("phone");
  if (email && (findByEmail(email) || rows.some((row) => row.email?.toLowerCase() === email))) {
    taken.push("email");
  }
  if (taken.length > 0) return { status: "taken", fields: taken };
  const row: TeamRow = {
    userId: `usr-${crypto.randomUUID()}`,
    accountId: session.accountId,
    name,
    phone,
    email,
    role: input.role,
    passwordSet: false,
    joinedAt: new Date().toISOString(),
    removed: false,
  };
  saveTeamRow(row);
  return { status: "ok", value: toMember(row) };
}

const isLastAdmin = (row: TeamRow) =>
  row.role === "admin" &&
  members(row.accountId).filter((other) => other.role === "admin").length === 1;

export function changeMemberRole(
  session: Session,
  id: string,
  role: TeamRole,
): MerchantResult<TeamMember> {
  if (!isAdmin(session)) return forbidden;
  const row = teamMember(session.accountId, id);
  if (!row) return notFound;
  if (role !== "admin" && isLastAdmin(row)) return { status: "lastAdmin" };
  const next = { ...row, role };
  saveTeamRow(next);
  return { status: "ok", value: toMember(next) };
}

export function removeTeamMember(session: Session, id: string): MerchantResult<null> {
  if (!isAdmin(session)) return forbidden;
  const row = allTeamRows().find(
    (other) => other.accountId === session.accountId && other.userId === id,
  );
  if (!row) return notFound;
  // Removing a removed member again answers like the first time.
  if (row.removed) return { status: "ok", value: null };
  if (isLastAdmin(row)) return { status: "lastAdmin" };
  // A person who never used the account is erased (R105), as on the API: their phone and e-mail are free again.
  const erased = row.passwordSet ? {} : { name: null, phone: "", email: null };
  saveTeamRow({ ...row, ...erased, removed: true });
  revokeKeysCreatedBy(session.accountId, id);
  return { status: "ok", value: null };
}

export const PICKUP_POINTS = "fg.mock.pickupPoints";

type PointRow = PickupPoint & { accountId: string; archived?: boolean };

/** The fixtures, overridden and extended by the saved rows. Archived rows are kept, never listed. */
function pointRows(accountId: string): PointRow[] {
  const saved = readTable<PointRow>(PICKUP_POINTS);
  const added = Object.values(saved).filter(
    (row) => !FIXTURE_PICKUP_POINTS.some((point) => point.id === row.id),
  );
  return [...FIXTURE_PICKUP_POINTS.map((point) => saved[point.id] ?? point), ...added].filter(
    (row) => row.accountId === accountId,
  );
}

// Rows written before pins (or the default) were kept have none.
const toPoint = ({ id, label, text, landmark, pin, isDefault }: PointRow): PickupPoint => ({
  id,
  label,
  text,
  landmark,
  pin: pin ?? null,
  isDefault: isDefault ?? false,
});

export function listPickupPoints(session: Session): PickupPoint[] {
  return pointRows(session.accountId)
    .filter((row) => !row.archived)
    .map(toPoint);
}

/** `id` null creates one. Another company's point and a deleted one answer `notFound`. */
export function savePickupPoint(
  session: Session,
  id: string | null,
  input: PickupPointInput,
): MerchantResult<PickupPoint> {
  if (!isAdmin(session)) return forbidden;
  const fields = (["label", "text"] as const).filter((name) => !input[name].trim());
  if (fields.length > 0) return { status: "invalid", fields };
  const stored = pointRows(session.accountId).find((row) => row.id === id && !row.archived);
  if (id !== null && !stored) return notFound;
  const row: PointRow = {
    id: id ?? `pup-${crypto.randomUUID()}`,
    accountId: session.accountId,
    label: input.label.trim(),
    text: input.text.trim(),
    landmark: input.landmark.trim(),
    pin: nextPin(input.pin, stored?.pin ?? null, stored?.text === input.text.trim()),
    isDefault: stored?.isDefault ?? false,
  };
  writeRow(PICKUP_POINTS, row.id, row);
  return { status: "ok", value: toPoint(row) };
}

export function archivePickupPoint(session: Session, id: string): MerchantResult<null> {
  if (!isAdmin(session)) return forbidden;
  const row = pointRows(session.accountId).find((other) => other.id === id);
  if (!row) return notFound;
  writeRow<PointRow>(PICKUP_POINTS, id, { ...row, archived: true, isDefault: false });
  return { status: "ok", value: null };
}

/** The company has one default at most: setting it takes it from the others. */
export function setDefaultPickupPoint(session: Session, id: string): MerchantResult<null> {
  if (!isAdmin(session)) return forbidden;
  const rows = pointRows(session.accountId).filter((row) => !row.archived);
  if (!rows.some((row) => row.id === id)) return notFound;
  for (const row of rows) {
    if (!!row.isDefault === (row.id === id)) continue;
    writeRow<PointRow>(PICKUP_POINTS, row.id, { ...row, isDefault: row.id === id });
  }
  return { status: "ok", value: null };
}
