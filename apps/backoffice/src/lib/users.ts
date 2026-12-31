import type { components, paths } from "@fastgo/contract";
import { BACKOFFICE_ROLES, RIGHTS, rightOf } from "@fastgo/domain";
import type { BackofficeRole, RightRow } from "@fastgo/domain";
import { listAnswer, sendStep, type ListAnswer, type StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";
import { todayTunis } from "./dates";

// ADM7 (A31, DR33, DR34, CC3): staff accounts, the role requests that wait for Direction, and the rights matrix.

export type StaffUser = components["schemas"]["StaffUser"];
export type StaffRole = components["schemas"]["StaffRole"];
export type RoleChange = components["schemas"]["RoleChange"];
export type StaffUserCreate = components["schemas"]["StaffUserCreate"];
export type StaffUserUpdate = components["schemas"]["StaffUserUpdate"];
export type UsersQuery = NonNullable<paths["/v1/users"]["get"]["parameters"]["query"]>;
export type RoleChangeQuery = NonNullable<paths["/v1/role-changes"]["get"]["parameters"]["query"]>;

/** The 9 roles, in the order of the cahier's columns. */
export const STAFF_ROLES: readonly StaffRole[] = [...BACKOFFICE_ROLES, "hr"];
export const MATRIX_COLUMNS = STAFF_ROLES;
export const matrixRows = (): RightRow[] => Object.keys(RIGHTS) as RightRow[];

export const canManageUsers = (role: BackofficeRole): boolean => rightOf(role, "DR33") === "G";
export const canApprove = (role: BackofficeRole): boolean => rightOf(role, "DR34") === "D";

export type UsersTab = "utilisateurs" | "demandes" | "matrice";
export function tabsFor(role: BackofficeRole): UsersTab[] {
  const rest: UsersTab[] = ["demandes", "matrice"];
  if (canManageUsers(role)) return ["utilisateurs", ...rest];
  return rightOf(role, "DR34") === "–" ? [] : rest;
}
export function parseTab(value: string | null, role: BackofficeRole): UsersTab | undefined {
  const tabs = tabsFor(role);
  return tabs.find((t) => t === value) ?? tabs[0];
}

export const STATUS_VIEWS = ["all", "active", "invited", "awaiting_approval", "disabled"] as const;
export type StatusView = (typeof STATUS_VIEWS)[number];
export const CHANGE_VIEWS = ["pending", "approved", "refused", "canceled", "all"] as const;
export type ChangeView = (typeof CHANGE_VIEWS)[number];

export const parseStatusView = (v: string | null): StatusView =>
  STATUS_VIEWS.find((s) => s === v) ?? "all";
export const parseRoleChangeView = (v: string | null): ChangeView =>
  CHANGE_VIEWS.find((s) => s === v) ?? "pending";
export const usersQuery = (view: StatusView): UsersQuery =>
  view === "all" ? {} : { status: [view] };
export const roleChangeQuery = (view: ChangeView): RoleChangeQuery =>
  view === "all" ? {} : { status: [view] };

/** The address of A31: the tab, and each view when it is not the default. */
export function usersSearch(tab: UsersTab, status: StatusView, change: ChangeView): string {
  const search = new URLSearchParams({ onglet: tab });
  if (tab === "utilisateurs" && status !== "all") search.set("statut", status);
  if (tab === "demandes" && change !== "pending") search.set("demandes", change);
  return search.toString();
}

/** DR34, CC3: a role that carries an accounting right waits for Direction. */
export const needsApproval = (role: StaffRole): boolean =>
  role === "accountant" || role === "management";

/** Only what changed; nothing changed is no call. */
export function patchOf(
  user: Pick<StaffUser, "name" | "role">,
  name: string,
  role: StaffRole,
): StaffUserUpdate | null {
  const patch: StaffUserUpdate = {};
  const next = name.trim();
  if (next !== "" && next !== user.name) patch.name = next;
  if (role !== user.role) patch.role = role;
  return Object.keys(patch).length > 0 ? patch : null;
}

export type SignInAgo =
  { kind: "never" | "now" | "yesterday" | "date" } | { kind: "minutes" | "hours"; count: number };

export function signInAgo(value: string | null, now: Date): SignInAgo {
  if (value === null) return { kind: "never" };
  const at = new Date(value);
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (minutes < 1) return { kind: "now" };
  if (minutes < 60) return { kind: "minutes", count: minutes };
  if (todayTunis(at) === todayTunis(now)) return { kind: "hours", count: Math.floor(minutes / 60) };
  const yesterday = todayTunis(new Date(now.getTime() - 86_400_000));
  return todayTunis(at) === yesterday ? { kind: "yesterday" } : { kind: "date" };
}

/** Whether `me` approves this request, or why not (CC3: never the requester, never the person). */
export function approvalState(
  change: Pick<RoleChange, "status" | "requested_by" | "user_id">,
  me: string,
): "approvable" | "requester" | "self" | "none" {
  if (change.status !== "pending") return "none";
  if (change.requested_by === me) return "requester";
  return change.user_id === me ? "self" : "approvable";
}

// ---- Refusals -------------------------------------------------------------------------------------------------------------------

const REASONS = [
  "emailTaken",
  "ownAccount",
  "lastManagement",
  "notInvited",
  "requestedBySelf",
  "notPending",
  "lastAdmin",
] as const;

/** A key of `backoffice.users.errors`. */
export type UserRefusal =
  | (typeof REASONS)[number]
  | "keyReused"
  | "tooMany"
  | "forbidden"
  | "notFound"
  | "busy"
  | "invalid";
export type UserStep<T> = StepAnswerOf<T, UserRefusal>;

export function userRefusalOf(status: number, body: unknown): UserRefusal | null {
  const error = (body as { error?: { code?: string; fields?: { reason?: string }[] } } | undefined)
    ?.error;
  const reasons = (error?.fields ?? []).map((f) => f.reason);
  if (status >= 500) return null;
  const named = REASONS.find((r) => reasons.includes(r));
  if (named) return named;
  if (status === 403) return "forbidden";
  if (status === 404) return "notFound";
  if (status === 409) return error?.code === "KEY_REUSED" ? "keyReused" : "busy";
  if (status === 429) return "tooMany";
  return status === 400 || status === 422 ? "invalid" : null;
}

// ---- Reads and steps --------------------------------------------------------------------------------------------------------------

const explode = { array: { style: "form" as const, explode: true } };

export async function fetchUsers(
  client: ApiClient,
  query: UsersQuery,
  cursor?: string,
): Promise<ListAnswer<StaffUser>> {
  try {
    const { data, response } = await client.GET("/v1/users", {
      params: { query: cursor ? { ...query, cursor } : query },
      querySerializer: explode,
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

export async function fetchRoleChanges(
  client: ApiClient,
  query: RoleChangeQuery,
  cursor?: string,
): Promise<ListAnswer<RoleChange>> {
  try {
    const { data, response } = await client.GET("/v1/role-changes", {
      params: { query: cursor ? { ...query, cursor } : query },
      querySerializer: explode,
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

export const createUser = (
  client: ApiClient,
  body: StaffUserCreate,
): Promise<UserStep<StaffUser>> =>
  sendStep(() => client.POST("/v1/users", { body }), userRefusalOf);

export const updateUser = (
  client: ApiClient,
  id: string,
  body: StaffUserUpdate,
): Promise<UserStep<StaffUser>> =>
  sendStep(() => client.PATCH("/v1/users/{id}", { params: { path: { id } }, body }), userRefusalOf);

export const resendInvitation = (client: ApiClient, id: string): Promise<UserStep<StaffUser>> =>
  sendStep(
    () => client.POST("/v1/users/{id}/invitation", { params: { path: { id } } }),
    userRefusalOf,
  );

export const approveRoleChange = (
  client: ApiClient,
  id: string,
  key: string,
): Promise<UserStep<RoleChange>> =>
  sendStep(
    () =>
      client.POST("/v1/role-changes/{id}/approve", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
      }),
    userRefusalOf,
  );

export const refuseRoleChange = (
  client: ApiClient,
  id: string,
  key: string,
): Promise<UserStep<RoleChange>> =>
  sendStep(
    () =>
      client.POST("/v1/role-changes/{id}/refuse", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
      }),
    userRefusalOf,
  );

/**
 * Cancels the request `id` by asking for the role already held. The waiting requests are read first: once Direction has decided, the same
 * call would ask for a new change. No answer to that read, no call.
 */
export async function cancelRoleRequest(
  client: ApiClient,
  user: Pick<StaffUser, "id" | "role">,
  id: string,
): Promise<UserStep<StaffUser>> {
  let cursor: string | undefined;
  for (;;) {
    const page = await fetchRoleChanges(client, { status: ["pending"] }, cursor);
    if (page.status === "unauthorized") return { status: "unauthorized" };
    if (page.status !== "ok") return { status: "unavailable" };
    if (page.items.some((c) => c.id === id))
      return updateUser(client, user.id, { role: user.role });
    if (page.nextCursor === null) return { status: "refused", refusal: "notPending" };
    cursor = page.nextCursor;
  }
}
