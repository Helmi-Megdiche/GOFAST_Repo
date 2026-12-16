import type { ReactNode } from "react";
import { resolveLocale, type PageParams } from "@/lib/page";

type Props = PageParams & { children: ReactNode };

/** The recipient's personal link (SUI-02): no site chrome, only the page. lang and dir stay in [locale]/layout.tsx. */
export default async function RecipientLayout({ children, params }: Props) {
  await resolveLocale(params);
  return <main id="main">{children}</main>;
}
