"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button } from "@fastgo/ui";
import type { ListAnswer } from "@/lib/answers";
import type { ApiClient } from "@/lib/api";
import { useSession } from "./session";

type Extra<T> = { base: ListAnswer<T>; items: T[]; next: string | null };

/**
 * "Load more" on a cursor list: the first page comes from the read, the next ones are appended here. A new read (a reload, another filter)
 * is a new `answer` object, which drops what was appended, so the list never shows pages from before.
 */
export function usePagedList<T>(
  answer: Extract<ListAnswer<T>, { status: "ok" }>,
  loadPage: (client: ApiClient, cursor: string) => Promise<ListAnswer<T>>,
) {
  const { client } = useSession();
  const [extra, setExtra] = useState<Extra<T> | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const current = extra && extra.base === answer ? extra : null;
  const items = current ? [...answer.items, ...current.items] : answer.items;
  const next = current ? current.next : answer.nextCursor;
  async function more() {
    if (next === null) return;
    setBusy(true);
    setFailed(false);
    const page = await loadPage(client, next);
    setBusy(false);
    if (page.status !== "ok") return setFailed(true);
    setExtra({
      base: answer,
      items: [...(current?.items ?? []), ...page.items],
      next: page.nextCursor,
    });
  }
  return { items, hasMore: next !== null, busy, failed, more };
}

/** The footer of a list: how many rows are shown, and the button for the next page. */
export function MoreFooter({
  count,
  hasMore,
  busy,
  failed,
  onMore,
}: {
  count: number;
  hasMore: boolean;
  busy: boolean;
  failed: boolean;
  onMore: () => void;
}) {
  const t = useTranslations("backoffice.list");
  // The list already says that it is empty.
  if (count === 0 && !hasMore) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3">
      <p className="text-sm text-muted">
        {t.rich("shown", { count, n: (chunks) => <bdi dir="ltr">{chunks}</bdi> })}
      </p>
      {failed ? <Alert tone="error">{t("moreError")}</Alert> : null}
      {hasMore ? (
        <Button size="sm" variant="secondary" onClick={onMore} disabled={busy} aria-busy={busy}>
          {t("loadMore")}
        </Button>
      ) : null}
    </div>
  );
}
