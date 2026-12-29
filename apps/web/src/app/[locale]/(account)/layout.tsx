import type { ReactNode } from "react";
import { Container } from "@fastgo/ui";
import { SignOutButton } from "@/components/account/sign-out-button";
import { SpaceTabs } from "@/components/account/space-tabs";
import { SpaceNav } from "@/components/account/space-nav";
import { SpaceFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { resolveLocale, type PageParams } from "@/lib/page";

type Props = PageParams & { children: ReactNode };

/** Client space chrome (ESP-02): the space nav and the sign-out are in the header (C01). */
export default async function AccountLayout({ children, params }: Props) {
  await resolveLocale(params);
  return (
    <>
      {/* The footer is at the bottom of the window, on a phone just below it, where it does not jump when the page has its answer (L1, WD5). */}
      <div className="flex min-h-dvh flex-col">
        <SiteHeader space="customer" />
        <main id="main" className="flex-1 max-md:min-h-[calc(100dvh-4rem)]">
          <Container className="flex flex-col gap-6 py-8 max-md:py-5">
            {/* Where the header has no room for them: the phone has its bar, from 1100 px the header has them (WD1). */}
            <div className="flex items-start justify-between gap-4 max-md:hidden min-[68.75rem]:hidden">
              <SpaceNav kind="customer" look="line" />
              <SignOutButton />
            </div>
            {children}
          </Container>
        </main>
        <SpaceFooter />
      </div>
      <SpaceTabs kind="customer" />
    </>
  );
}
