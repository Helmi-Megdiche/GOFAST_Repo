import { Suspense } from "react";
import { SettingsScreen } from "@/components/settings/settings-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** A33 (DR34): the settings in force and the requested changes. The tab and the view are read from the address. */
export default async function SettingsPage({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <Suspense>
      <SettingsScreen />
    </Suspense>
  );
}
