import type { ReactNode } from "react";
import { Container } from "@fastgo/ui";
import { SignOutButton } from "@/components/account/sign-out-button";
import { SpaceTabs } from "@/components/account/space-tabs";
import { SpaceNav } from "@/components/account/space-nav";
import { SpaceFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { resolveLocale, type PageParams } from "@/lib/page";

type Props = PageParams & { children: ReactNode };

/** Merchant space chrome (PRO-01): site header, the space nav and sign-out beside the page. */
export default async function ProLayout({ children, params }: Props) {
  await resolveLocale(params);
  return (
    <>
      {/* The footer is at the bottom of the window, on a phone just below it, where it does not jump when the page has its answer (L1, WD5). */}
      <div className="flex min-h-dvh flex-col">
        <SiteHeader space="merchant" />
        <main id="main" className="flex-1 max-md:min-h-[calc(100dvh-4rem)]">
          <Container className="flex flex-col gap-6 py-8 max-md:py-5 md:flex-row md:items-start">
            <aside className="flex flex-col gap-4 max-md:hidden md:w-56">
              <SpaceNav kind="merchant" look="side" />
              <SignOutButton />
            </aside>
            <div className="flex min-w-0 flex-1 flex-col gap-6">{children}</div>
          </Container>
        </main>
        <SpaceFooter />
      </div>
      <SpaceTabs kind="merchant" />
    </>
  );
}
