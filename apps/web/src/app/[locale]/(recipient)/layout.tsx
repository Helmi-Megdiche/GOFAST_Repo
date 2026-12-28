import type { ReactNode } from "react";
import { MotionToggle } from "@/components/motion-toggle";
import { resolveLocale, type PageParams } from "@/lib/page";

type Props = PageParams & { children: ReactNode };

/** The recipient's personal link (SUI-02): no site chrome, only the page. lang and dir stay in [locale]/layout.tsx. */
export default async function RecipientLayout({ children, params }: Props) {
  await resolveLocale(params);
  return (
    <>
      <main id="main">{children}</main>
      <footer className="flex justify-center px-4 pb-6 text-xs text-muted">
        <MotionToggle />
      </footer>
    </>
  );
}
