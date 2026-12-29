import type { BackofficeRole } from "@fastgo/domain";
import {
  alertFamily,
  groupByDay,
  type AlertDay,
  type AlertFamily,
  type StaffAlert,
} from "./alerts";
import { todayTunis } from "./dates";
import type { StaffAlertKind } from "./live";
import { canOpen } from "./nav";

// RA7 (BO-01, R407): the list grouped by reason and Tunis day. Pure: what is grouped, in which order, where the focus goes, and how a
// whole group is marked as handled.

/** How grave a family is, from the tones of the list today: the orange of orders, then the amber of warnings, then the calm ones. */
const RANKS: Record<AlertFamily, number> = {
  order: 0,
  delivery: 1,
  claim: 1,
  vehicle: 1,
  system: 1,
  cash: 2,
  invoice: 2,
};

export type AlertGroup = {
  /** Stable while the list is read again: the day and the kind. */
  key: string;
  kind: StaffAlertKind;
  /** Newest first. */
  items: StaffAlert[];
  open: StaffAlert[];
  /** The `created_at` of the oldest one loaded. */
  oldest: string;
  /** More alerts of this day may not be loaded yet: the count is a minimum. */
  partial: boolean;
};

export type GroupedDay = { day: string; label: AlertDay["label"]; groups: AlertGroup[] };

/**
 * The alerts (newest first) by day, then by kind. Inside a day: by gravity, then by the newest alert. `loadedTo` is the `created_at` of
 * the last alert read when there are more pages (else null): only its day can still miss alerts, every later day is whole.
 */
export function groupAlerts(
  items: readonly StaffAlert[],
  loadedTo: string | null,
  today: string = todayTunis(),
): GroupedDay[] {
  const boundary = loadedTo === null ? null : todayTunis(new Date(loadedTo));
  return groupByDay(items, today).map(({ day, label, items: ofDay }) => {
    const byKind = new Map<StaffAlertKind, StaffAlert[]>();
    for (const alert of ofDay) {
      const list = byKind.get(alert.kind);
      if (list) list.push(alert);
      else byKind.set(alert.kind, [alert]);
    }
    // A Map keeps the order of first appearance, the newest of each kind first: a stable sort by gravity is all that is left.
    const groups = [...byKind]
      .map(([kind, list]) => ({
        key: `${day}|${kind}`,
        kind,
        items: list,
        open: list.filter((a) => a.state === "open"),
        oldest: list[list.length - 1]!.created_at,
        partial: boundary !== null && day <= boundary,
      }))
      .sort((a, b) => RANKS[alertFamily(a.kind)] - RANKS[alertFamily(b.kind)]);
    return { day, label, groups };
  });
}

/** How many rows a group opens with; one more than this is not worth a button. */
export const ROWS_FIRST = 3;
/** The first rows, plus those `seen` before: what a person has had in sight does not leave because a newer alert arrived. */
export const rowsShown = <T extends { id: string }>(
  rows: readonly T[],
  all: boolean,
  seen?: ReadonlySet<string>,
): readonly T[] =>
  all || rows.length <= ROWS_FIRST + 1
    ? rows
    : rows.filter((row, i) => i < ROWS_FIRST || seen?.has(row.id));

/** A place the focus can go: the button of a row, or the header of a group. */
export type FocusStop = { alert: string } | { group: string };

/** The stops after this alert in the order of the screen: the rows that follow in its group, then the later groups and single rows. */
export function stopsAfterAlert(days: readonly GroupedDay[], id: string): FocusStop[] {
  const groups = days.flatMap((d) => d.groups);
  const at = groups.findIndex((g) => g.items.some((a) => a.id === id));
  if (at < 0) return [];
  const own = groups[at]!.items;
  const rest = own.slice(own.findIndex((a) => a.id === id) + 1).map((a) => ({ alert: a.id }));
  return [...rest, ...groups.slice(at + 1).flatMap(stopsOf)];
}

/** A single alert is its row. A group is its header, and its row when only one of them is left after a step. */
const stopsOf = (group: AlertGroup): FocusStop[] => [
  ...(group.items.length > 1 ? [{ group: group.key }] : []),
  ...group.items.map((a) => ({ alert: a.id })),
];

/** The stops after a whole group was handled: what is left of it first, then what follows. */
export function stopsFromGroup(days: readonly GroupedDay[], key: string): FocusStop[] {
  const groups = days.flatMap((d) => d.groups);
  const at = groups.findIndex((g) => g.key === key);
  return at < 0 ? [] : groups.slice(at).flatMap(stopsOf);
}

/**
 * The list that shows what a kind of alert is about, already filtered. Only the kinds with such a list, and only for a role that may
 * open it; null for the others (each row keeps its own link).
 */
const LISTS: Partial<Record<StaffAlertKind, { slug: string; path: string }>> = {
  confirmationWaiting: { slug: "a-confirmer", path: "/a-confirmer" },
  agentValidationRequested: { slug: "colis", path: "/colis?file=agent_validation" },
  weightPriceWaiting: { slug: "colis", path: "/colis?file=price_answer" },
  parcelsToRecover: { slug: "colis", path: "/colis?file=to_recover" },
  cashNotRemitted: { slug: "caisses", path: "/caisses?late=true" },
  cashGap: { slug: "caisses", path: "/caisses?status=counted&status=gapPending" },
  cashEscalated: { slug: "caisses", path: "/caisses?status=escalated" },
  ttnDown: { slug: "factures", path: "/factures?vue=ttn" },
  ttnRejected: { slug: "factures", path: "/factures?vue=ttnRefused" },
};

export function alertList(kind: StaffAlertKind, role: BackofficeRole): string | null {
  const list = LISTS[kind];
  return list && canOpen(role, list.slug) ? list.path : null;
}

/** How many PATCHes run at once. The API sets no limit on this route; four keeps one browser modest. */
export const AT_ONCE = 4;

/**
 * Sends one step for each id, `AT_ONCE` at a time. The first answer that is not a success stops it: nothing new is sent, the ones in
 * flight are waited for. `done` lists the ids that succeeded, `failure` the first other answer (null when all went through).
 */
export async function sendEach<A extends { status: string }>(
  ids: readonly string[],
  send: (id: string) => Promise<A>,
  onDone: (done: number) => void = () => {},
  atOnce: number = AT_ONCE,
): Promise<{ done: string[]; failure: Exclude<A, { status: "ok" }> | null }> {
  const done: string[] = [];
  let failure: Exclude<A, { status: "ok" }> | null = null;
  let next = 0;
  const worker = async () => {
    while (failure === null && next < ids.length) {
      const id = ids[next++]!;
      const answer = await send(id);
      if (answer.status === "ok") {
        done.push(id);
        onDone(done.length);
      } else failure ??= answer as Exclude<A, { status: "ok" }>;
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, ids.length) }, worker));
  return { done, failure };
}

/**
 * How many of `ids` are handled, after a run that stopped: the ones whose PATCH succeeded, and for the others what a fresh read says.
 * An id that is not in a whole list of open alerts is no longer open. Null when one cannot be told: a lost answer and a list that
 * was not read, or not read to its end.
 */
export function handledCount(
  ids: readonly string[],
  done: readonly string[],
  fresh: { items: readonly { id: string; state: string }[]; nextCursor: string | null } | null,
  openOnly: boolean,
): number | null {
  const answered = new Set(done);
  const states = new Map(fresh?.items.map((a) => [a.id, a.state]));
  let handled = 0;
  for (const id of ids) {
    if (answered.has(id)) handled++;
    else if (!fresh) return null;
    else if (states.has(id)) handled += states.get(id) === "handled" ? 1 : 0;
    else if (openOnly && fresh.nextCursor === null) handled++;
    else return null;
  }
  return handled;
}
