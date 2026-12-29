import type { ReactNode } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { Card, Ltr } from "@fastgo/ui";
import { isBackofficeRole } from "@fastgo/domain";
import { canOpen } from "@/lib/nav";
import { useSession } from "../session";

/** Numbers, amounts and codes stay left to right inside Arabic text. */
export const n = (chunks: ReactNode) => <Ltr>{chunks}</Ltr>;

/** Whether the role of the session may open a screen (the matrix), as in the sidebar. */
export function useMayOpen(): (slug: string) => boolean {
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  return (slug) => isBackofficeRole(role) && canOpen(role, slug);
}

export function Na() {
  const t = useTranslations("backoffice.dashboard");
  return <span className="text-base font-medium text-muted">{t("na")}</span>;
}

/** A whole number grouped like the ratios (1 234), left to right. */
export function Num({ value }: { value: number }) {
  const format = useFormatter();
  return <Ltr>{format.number(value)}</Ltr>;
}

/** A count, or "not available yet" when the API says null. */
export const count = (value: number | null) => (value === null ? <Na /> : <Num value={value} />);

export function Section({
  id,
  title,
  aside,
  children,
}: {
  id: string;
  title: string;
  /** Beside the title, at the end. */
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card as="section" aria-labelledby={id} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={id} className="text-h4">
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </Card>
  );
}
