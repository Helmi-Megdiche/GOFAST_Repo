"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Alert, PageHeader, Tabs } from "@fastgo/ui";
import { usePathname, useRouter } from "@/i18n/navigation";
import { canApproveChange, canAskChange, canReadSettings, parseChangeView } from "@/lib/settings";
import { useRole } from "../merchants/shared";
import { useFocusBack } from "../use-focus-back";
import { ForbiddenPage } from "../orders/read-states";
import { RequestDialog, type RequestTarget } from "./request-dialog";
import { RequestsTab } from "./requests-tab";
import { ValuesTab } from "./values-tab";

/** A33 (DR34, CC3): management and admin only. */
export function SettingsScreen() {
  const role = useRole();
  const t = useTranslations("backoffice.settings");
  const nav = useTranslations("backoffice.nav.items");
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [notice, setNotice] = useState<{ text: string; tone: "success" | "warning" } | null>(null);
  const [asking, setAsking] = useState<RequestTarget | null>(null);
  // Bumped after a change, so both tabs read again.
  const [version, setVersion] = useState(0);
  // The values tab says whether they are read: the request dialog stands outside it.
  const [read, setRead] = useState(false);
  const focusBack = useFocusBack(read);
  if (!role || !canReadSettings(role)) return <ForbiddenPage />;

  const view = parseChangeView(params.get("demandes"));
  const changed = (message: string | null, tone: "success" | "warning" = "success") => {
    setNotice(message === null ? null : { text: message, tone });
    setVersion((n) => n + 1);
  };
  return (
    <>
      <PageHeader title={nav("parametres")} />
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      <Tabs
        label={t("tabsLabel")}
        defaultValue={params.get("onglet") === "demandes" ? "demandes" : "valeurs"}
        className="min-w-0"
        items={[
          {
            value: "valeurs",
            label: t("tabs.values"),
            content: (
              <ValuesTab
                version={version}
                onRead={setRead}
                onAsk={
                  canAskChange(role)
                    ? (target) => {
                        setNotice(null);
                        setAsking(target);
                      }
                    : undefined
                }
              />
            ),
          },
          {
            value: "demandes",
            label: t("tabs.requests"),
            content: (
              <RequestsTab
                view={view}
                version={version}
                canApprove={canApproveChange(role)}
                canAsk={canAskChange(role)}
                onView={(v) =>
                  router.push(`${pathname}?onglet=demandes&demandes=${v}`, { scroll: false })
                }
                onOpen={() => setNotice(null)}
                onChanged={changed}
              />
            ),
          },
        ]}
      />
      <RequestDialog
        target={asking}
        onClose={(sent, stale) => {
          if ((sent || stale) && asking) {
            const opener = `li[data-setting="${asking.setting}"] button`;
            const group = document.querySelector(opener)?.closest("[data-group]");
            focusBack({
              opener,
              card: group ? `[data-group="${group.getAttribute("data-group")}"]` : null,
            });
          }
          setAsking(null);
          if (sent) changed(t("request.done"));
          else if (stale) changed(null);
        }}
      />
    </>
  );
}
