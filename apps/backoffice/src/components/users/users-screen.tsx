"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Alert, PageHeader, Tabs, type TabItem } from "@fastgo/ui";
import { usePathname, useRouter } from "@/i18n/navigation";
import {
  canApprove,
  canManageUsers,
  parseRoleChangeView,
  parseStatusView,
  parseTab,
  tabsFor,
  usersSearch,
  type UsersTab,
} from "@/lib/users";
import { useRole } from "../merchants/shared";
import { ForbiddenPage } from "../orders/read-states";
import { InviteUser } from "./invite-dialog";
import { MatrixTab } from "./matrix-tab";
import { RequestsTab } from "./requests-tab";
import { UsersTabPanel } from "./users-tab";

/** A31 (DR33, DR34, CC3). Management never sees the accounts: GET /v1/users is the admin's alone. */
export function UsersScreen() {
  const role = useRole();
  const t = useTranslations("backoffice.users");
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [notice, setNotice] = useState<string | null>(null);
  // Bumped after a change, so every tab reads again.
  const [version, setVersion] = useState(0);
  if (!role || tabsFor(role).length === 0) return <ForbiddenPage />;

  const first = parseTab(params.get("onglet"), role);
  const status = parseStatusView(params.get("statut"));
  const change = parseRoleChangeView(params.get("demandes"));
  const go = (search: string) => router.push(`${pathname}?${search}`, { scroll: false });
  const changed = (message: string | null) => {
    setNotice(message);
    setVersion((n) => n + 1);
  };
  const content: Record<UsersTab, () => React.ReactNode> = {
    utilisateurs: () => (
      <UsersTabPanel
        view={status}
        version={version}
        onView={(v) => go(usersSearch("utilisateurs", v, change))}
        onChanged={changed}
      />
    ),
    demandes: () => (
      <RequestsTab
        view={change}
        version={version}
        canApprove={canApprove(role)}
        onView={(v) => go(usersSearch("demandes", status, v))}
        onChanged={changed}
      />
    ),
    matrice: () => <MatrixTab />,
  };
  const items: TabItem[] = tabsFor(role).map((tab) => ({
    value: tab,
    label: t(`tabs.${tab}`),
    content: content[tab](),
  }));
  return (
    <>
      <PageHeader
        title={t("title")}
        actions={canManageUsers(role) ? <InviteUser onDone={changed} /> : undefined}
      />
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      <Tabs items={items} label={t("tabsLabel")} defaultValue={first} className="min-w-0" />
    </>
  );
}
