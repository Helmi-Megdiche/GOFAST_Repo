"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button, Icon, PageHeader, Tabs } from "@fastgo/ui";
import { todayTunis } from "@/lib/dates";
import { isShellRole, type ShellRole } from "@/lib/nav";
import {
  HR_TABS,
  fetchStaffFiles,
  hrSearch,
  parseHrTab,
  parsePerson,
  readsHr,
  writesHr,
  type HrTab,
} from "@/lib/staff";
import { parseMonth } from "@/lib/tunis-time";
import { ltrNumber } from "../format";
import { ForbiddenPage } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useAddressFilters } from "../use-address-filters";
import { useSession } from "../session";
import { ClockingTab } from "./clocking-tab";
import { EmployeesTab, type Presence } from "./employees-tab";
import { CreateFileDialog } from "./file-form";
import { Leaves } from "./leaves-tab";

const SEARCH_DEBOUNCE_MS = 300;
const ADD = {
  employes: "employees.add",
  conges: "leaves.add",
  pointage: "clocking.add",
} as const;

/** The role of the person signed in, `hr` included. */
export function useHrRole(): ShellRole | null {
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  return isShellRole(role) && readsHr(role) ? role : null;
}

/** A26 (GES-06, DR36): "RH", with the tab in the address (`?onglet=`). Direction reads, RH also writes. */
export function HrScreen() {
  const role = useHrRole();
  return role ? <Hr role={role} /> : <ForbiddenPage />;
}

function Hr({ role }: { role: ShellRole }) {
  const t = useTranslations("backoffice.hr");
  const params = useSearchParams();
  const writes = writesHr(role);
  const [filters, move] = useAddressFilters(
    {
      tab: parseHrTab(params.get("onglet")),
      month: parseMonth(params.get("mois"), todayTunis()),
      person: parsePerson(params.get("personne")),
    },
    (next) => hrSearch(next.tab, next.month, next.person),
  );
  const { tab, month, person } = filters;

  // The search of a name stays here: never in the address.
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [presence, setPresence] = useState<Presence>("present");
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1) ?? null;
  useEffect(() => {
    if (text.trim() === q) return;
    const timer = setTimeout(() => {
      setQ(text.trim());
      setCursors([]);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text, q]);
  // Read on every tab: its answer also says how many leaves wait.
  const files = useRead(
    (client) =>
      fetchStaffFiles(client, { ...(q ? { q } : {}), present: presence === "present" }, cursor),
    `hr:files ${presence} ${q} ${cursors.join(",")}`,
  );
  const [waiting, setWaiting] = useState(0);
  const count = files.answer?.status === "ok" ? files.answer.leavesRequested : waiting;
  if (count !== waiting) setWaiting(count);
  const [adding, setAdding] = useState(false);

  if (files.answer?.status === "forbidden") return <ForbiddenPage />;
  const go = (next: Partial<typeof filters>) => {
    setAdding(false);
    move({ ...filters, ...next });
  };
  const closeAdd = () => setAdding(false);
  const panel = (name: HrTab) =>
    tab !== name ? null : (
      <div className="pt-4">
        {name === "employes" ? (
          <EmployeesTab
            answer={files.answer}
            text={text}
            searched={q}
            onText={setText}
            presence={presence}
            onPresence={(next) => {
              setPresence(next);
              setCursors([]);
            }}
            page={cursors.length + 1}
            onPrevious={() => setCursors(cursors.slice(0, -1))}
            onNext={(next) => setCursors([...cursors, next])}
            // A refused page (stale cursor) retries from the first page; any other failure retries as it is.
            onRetry={() =>
              files.answer?.status === "rejected" && cursor ? setCursors([]) : files.reload()
            }
          />
        ) : name === "conges" ? (
          <Leaves writes={writes} adding={adding} onCloseAdd={closeAdd} onChanged={files.refresh} />
        ) : (
          <ClockingTab
            writes={writes}
            month={month}
            person={person}
            onMonth={(next) => go({ month: next })}
            onPerson={(next) => go({ person: next })}
            adding={adding}
            onCloseAdd={closeAdd}
          />
        )}
      </div>
    );

  return (
    <>
      <PageHeader
        title={t("title")}
        actions={
          writes ? (
            <Button onClick={() => setAdding(true)}>
              <Icon name="plus" size="sm" />
              {t(ADD[tab])}
            </Button>
          ) : null
        }
      />
      <Tabs
        label={t("tabsLabel")}
        value={tab}
        onChange={(next) => go({ tab: next as HrTab })}
        items={HR_TABS.map((name) => ({
          value: name,
          label:
            name === "conges" && count > 0
              ? t.rich("tabs.congesCount", { n: () => ltrNumber(count) })
              : t(`tabs.${name}`),
          content: panel(name),
        }))}
        className="min-w-0"
      />
      {adding && tab === "employes" ? (
        <CreateFileDialog onStale={files.reload} onClose={closeAdd} />
      ) : null}
    </>
  );
}
