import type { ComponentProps, ReactNode } from "react";
import { Link } from "@/i18n/navigation";

/**
 * The views of a page as underlined tabs that are links: the address is the source of truth and the shown one carries `aria-current`. The
 * tabs of one component held in state are `Tabs` of packages/ui; filters of a list are chips (`ViewChips`), not tabs.
 */
export function LinkTabs({
  label,
  items,
}: {
  label: string;
  items: {
    key: string;
    href: ComponentProps<typeof Link>["href"];
    current: boolean;
    children: ReactNode;
  }[];
}) {
  return (
    <nav aria-label={label} className="flex flex-wrap gap-x-1 border-b border-line">
      {items.map((item) => (
        <Link
          key={item.key}
          href={item.href}
          aria-current={item.current ? "page" : undefined}
          className={`-mb-px border-b-2 px-3.5 py-2.5 text-sm whitespace-nowrap ${
            item.current
              ? "border-orange font-semibold text-ink"
              : "border-transparent font-medium text-muted"
          }`}
        >
          {item.children}
        </Link>
      ))}
    </nav>
  );
}
