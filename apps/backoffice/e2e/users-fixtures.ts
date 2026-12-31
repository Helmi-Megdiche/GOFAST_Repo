import type { Call } from "./helpers";

// A stateful fake of the ADM5 routes (users, role changes) for A31. Fake names and addresses only.

export const ROLE_CHANGE = "c0000000-0000-4000-8000-000000000001";
const uid = (n: number) => `a0000000-0000-4000-8000-00000000000${n}`;

type User = Record<string, unknown> & { id: string; role: string; status: string; name: string };

const user = (
  id: string,
  name: string,
  role: string,
  over: Record<string, unknown> = {},
): User => ({
  id,
  name,
  email: `${name.split(" ")[0]!.toLowerCase()}@fastgo.example`,
  role,
  status: "active",
  two_factor: "active",
  last_sign_in_at: new Date(Date.now() - 5 * 60_000).toISOString(),
  invitation: null,
  pending_role_change: null,
  created_at: "2026-11-01T09:00:00Z",
  ...over,
});

const change = (over: Record<string, unknown> = {}) => ({
  id: ROLE_CHANGE,
  user_id: uid(4),
  user_name: "Hana T.",
  user_email: "hana@fastgo.example",
  role_before: null,
  role_after: "accountant",
  opens_account: true,
  status: "pending",
  requested_by: "acc-admin",
  requested_by_name: "Nadia B.",
  requested_at: "2026-12-20T09:00:00Z",
  approved_by: null,
  approved_by_name: null,
  approved_at: null,
  ...over,
});

const refusal = (status: number, code: string, name: string, reason: string) => ({
  status,
  body: { error: { code, message: "SERVER TEXT", fields: [{ name, reason }], trace_id: "tr" } },
});

export function usersApi() {
  const state = {
    users: [
      user("acc-admin", "Nadia B.", "admin"),
      user(uid(2), "Sana G.", "agent", { last_sign_in_at: null, two_factor: "locked" }),
      user(uid(3), "Omar L.", "customer_service", {
        status: "invited",
        two_factor: "to_configure",
        last_sign_in_at: null,
      }),
      user(uid(4), "Hana T.", "accountant", {
        status: "awaiting_approval",
        two_factor: "to_configure",
        last_sign_in_at: null,
        pending_role_change: change(),
      }),
    ],
    changes: [change()],
  };
  const handler = ({ method, path, search, body }: Call) => {
    const query = new URLSearchParams(search);
    const page = <T>(items: T[]) => ({ status: 200, body: { items, next_cursor: null } });
    const statuses = query.getAll("status");
    const keep = <T extends { status: unknown }>(items: T[]) =>
      statuses.length ? items.filter((i) => statuses.includes(i.status as string)) : items;
    if (path === "/v1/users" && method === "GET") return page(keep(state.users));
    if (path === "/v1/users" && method === "POST") {
      const sent = body as { name: string; email: string; role: string };
      if (state.users.some((u) => u.email === sent.email))
        return refusal(422, "RULE_REFUSED", "email", "emailTaken");
      const waits = ["accountant", "management"].includes(sent.role);
      const created = user(uid(5 + state.users.length - 4), sent.name, sent.role, {
        email: sent.email,
        status: waits ? "awaiting_approval" : "invited",
        two_factor: "to_configure",
        last_sign_in_at: null,
      });
      state.users.push(created);
      return { status: 201, body: created };
    }
    const one = /^\/v1\/users\/([^/]+)(\/invitation)?$/.exec(path);
    if (one) {
      const found = state.users.find((u) => u.id === one[1]);
      if (!found) return { status: 404 };
      if (one[2]) return { status: 200, body: found };
      const patch = body as { name?: string; role?: string; active?: boolean };
      if (patch.name) found.name = patch.name;
      if (patch.role) {
        if (patch.role !== found.role && ["accountant", "management"].includes(patch.role))
          found.pending_role_change = change({ user_id: found.id, role_after: patch.role });
        else {
          // The role already held cancels a waiting request.
          found.pending_role_change = null;
          found.role = patch.role;
        }
      }
      if (patch.active === false) found.status = "disabled";
      if (patch.active === true) found.status = "active";
      return { status: 200, body: found };
    }
    if (path === "/v1/role-changes" && method === "GET") return page(keep(state.changes));
    if (/^\/v1\/role-changes\/[^/]+\/refuse$/.test(path)) {
      const found = state.changes[0]!;
      Object.assign(found, { status: "refused" });
      return { status: 200, body: found };
    }
    if (/^\/v1\/role-changes\/[^/]+\/approve$/.test(path)) {
      const found = state.changes[0]!;
      Object.assign(found, {
        status: "approved",
        approved_by: "acc-management",
        approved_by_name: "Karim S.",
        approved_at: new Date().toISOString(),
      });
      return { status: 200, body: found };
    }
    return undefined;
  };
  return { state, handler, refusal, change };
}
