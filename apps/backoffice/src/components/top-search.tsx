"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Icon } from "@fastgo/ui";
import { Link, usePathname } from "@/i18n/navigation";
import { searchTarget, type SearchScope } from "@/lib/top-search";

/** The search of the top bar (A01): Enter opens the list that answers. */
export function TopSearch({ scope }: { scope: NonNullable<SearchScope> }) {
  const t = useTranslations("backoffice.shell.search");
  const pathname = usePathname();
  const [text, setText] = useState("");
  // Another page: the search is done. The field itself stays, and the focus with it.
  const [page, setPage] = useState(pathname);
  if (page !== pathname) {
    setPage(pathname);
    setText("");
  }
  const link = useRef<HTMLAnchorElement>(null);
  const target = searchTarget(text, scope);
  return (
    <form
      role="search"
      className="relative min-w-0 flex-1 md:max-w-96"
      onSubmit={(event) => {
        event.preventDefault();
        // A link and not the router: a form with unsaved changes asks before a link leaves it (useLeaveGuard).
        if (target) link.current?.click();
      }}
    >
      <Icon name="search" className="pointer-events-none absolute start-3 top-3 text-muted" />
      <input
        type="search"
        enterKeyHint="search"
        maxLength={100}
        aria-label={t(scope)}
        placeholder={t(scope)}
        value={text}
        onChange={(event) => setText(event.target.value)}
        className="h-11 w-full min-w-0 rounded-lg border border-field-border bg-fill-subtle ps-10 pe-3 text-base text-ink text-ellipsis placeholder:text-placeholder md:text-sm"
      />
      <Link ref={link} href={target ?? "/commandes"} prefetch={false} hidden tabIndex={-1} />
    </form>
  );
}
