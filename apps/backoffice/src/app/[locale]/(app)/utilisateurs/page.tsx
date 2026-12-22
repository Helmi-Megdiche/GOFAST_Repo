import { Suspense } from "react";
import { UsersScreen } from "@/components/users/users-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A31 (DR33, DR34). The tab and the chips are read from the address in the browser. */
export default async function UsersPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <UsersScreen />
    </Suspense>
  );
}
