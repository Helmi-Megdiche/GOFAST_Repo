"use client";

import { useTranslations } from "next-intl";
import { Card, Icon } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { profilePort } from "@/lib/data";
import { useSession } from "@/lib/data/use-session";
import { featureAvailable } from "./feature-available";
import { visibleNav, type NavKey } from "./space-nav-items";

/** What the phone's bar (L3) has no room for, as rows. A group with no page for the person's role is not there. */
export function SpaceRows({
  kind,
  groups,
}: {
  kind: "customer" | "merchant";
  groups: readonly (readonly NavKey[])[];
}) {
  const t = useTranslations("account.nav");
  const role = useSession()?.role ?? null;
  const entries = visibleNav(kind, role, (feature) => featureAvailable(profilePort(), feature));
  return groups.map((keys) => {
    const shown = keys.flatMap((key) => entries.filter((entry) => entry.key === key));
    return shown.length === 0 ? null : (
      <Card key={keys[0]} flush>
        <ul className="divide-y divide-line">
          {shown.map((entry) => (
            <li key={entry.key}>
              <Link
                href={entry.href}
                className="flex min-h-13 items-center justify-between gap-3 px-4 font-medium"
              >
                {t(entry.key)}
                <Icon name="cr" size="sm" className="text-muted" />
              </Link>
            </li>
          ))}
        </ul>
      </Card>
    );
  });
}
