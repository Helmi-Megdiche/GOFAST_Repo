import type { ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { useTranslations } from "use-intl";
import { Alert, Button, Icon } from "@fastgo/ui";
import type { ActivityLoad } from "@/lib/use-activity";

export const CARD = "rounded-2xl border border-line bg-surface";

/** The header of a sub-screen (AL19): back arrow and title. Back goes to the previous screen, or to `to` when there is none. */
export function BackHeader({
  to,
  busy = false,
  children,
}: {
  to: string;
  /** While something is being sent, the arrow waits for the answer. */
  busy?: boolean;
  children: ReactNode;
}) {
  const t = useTranslations("driverApp.activity");
  const navigate = useNavigate();
  return (
    <header className="flex min-h-16 items-center gap-2 bg-surface px-2">
      <Link
        to={to}
        aria-label={t("back")}
        aria-disabled={busy || undefined}
        className="inline-flex size-12 flex-none items-center justify-center rounded-full text-ink aria-disabled:opacity-50"
        onClick={(event) => {
          if (busy) {
            event.preventDefault();
            return;
          }
          const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
          if (idx === 0) return;
          event.preventDefault();
          void navigate(-1);
        }}
      >
        <Icon name="al" />
      </Link>
      <h1 className="text-xl font-semibold">{children}</h1>
    </header>
  );
}

/** The loading and error states of a read, with retry; `children` once it is there. `outOfRange` is each screen's own. */
export function Loaded<T>({
  load,
  reload,
  children,
}: {
  load: ActivityLoad<T>;
  reload: () => Promise<void>;
  children: (value: T) => ReactNode;
}) {
  const t = useTranslations("driverApp");
  if (load.status === "ok") return children(load.value);
  if (load.status === "loading")
    return (
      <p role="status" className="px-4 py-8 text-center text-muted">
        {t("loading")}
      </p>
    );
  return (
    <div className="flex flex-col items-center gap-4 px-4 py-8">
      <Alert tone="error" className="w-full text-start">
        {load.reason === "offline" ? t("activity.offline") : t("activity.loadError")}
      </Alert>
      <Button variant="secondary" onClick={() => void reload()}>
        {t("retry")}
      </Button>
    </div>
  );
}
