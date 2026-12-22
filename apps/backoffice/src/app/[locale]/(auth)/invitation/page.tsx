import { InvitationScreen } from "@/components/invitation/invitation-screen";
import { resolveLocale, type PageParams } from "@/lib/page";

/** T60: the page behind the invitation link. Public; the token is in the hash and read in the browser. */
export default async function InvitationPage({ params }: PageParams) {
  await resolveLocale(params);
  return <InvitationScreen />;
}
