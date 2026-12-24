// DEV builds on the mock only (`__FG_MOCK__`): what POST /v1/app/sessions does, on the website's mock data.
import { normalizePhone } from "@fastgo/domain";
import { createAccount, findByPhone, findTeamMemberByPhone, sessionFor } from "@/lib/data/accounts";
import { sharedAuthPort } from "@/lib/data";
import { consumeVerification, isTargetVerified } from "@/lib/data/otp";
import { setSession } from "@/lib/data/session";
import { announceSession, type ClientSession } from "./session";

export function createMockSession(): ClientSession {
  const unavailable = { status: "unavailable" } as const;
  return {
    async restore(onShowable) {
      onShowable?.();
    },
    async signIn(typed, _checkId, locale) {
      const phone = normalizePhone(typed);
      const target = { channel: "sms", value: phone ?? typed } as const;
      if (!phone || !isTargetVerified(target, "appSignIn")) return unavailable;
      let account = findByPhone(phone);
      if (findTeamMemberByPhone(phone) || (account && account.kind !== "customer"))
        return { status: "notCustomer" };
      if (!account) {
        const created = createAccount({ kind: "customer", name: "", phone, locale });
        if (created.status !== "created") return unavailable;
        account = created.account;
      }
      consumeVerification(target, "appSignIn");
      const session = sessionFor(account);
      setSession(session);
      announceSession();
      return { status: "ok", session, locale: account.locale ?? locale };
    },
    async signOut() {
      await sharedAuthPort().signOut();
      announceSession();
    },
  };
}
