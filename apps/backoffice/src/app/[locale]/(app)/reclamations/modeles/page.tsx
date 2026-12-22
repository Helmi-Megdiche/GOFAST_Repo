import { TemplatesScreen } from "@/components/claims/templates-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** BO-12: the reply templates. */
export default async function TemplatesPage({ params }: PageParams) {
  await resolveLocale(params);
  return <TemplatesScreen />;
}
