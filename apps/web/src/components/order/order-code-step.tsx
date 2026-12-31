"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocale } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Card } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import { AccountExists, CodeVerification } from "@/components/auth/code-verification";
import { signInUrl } from "@/lib/api/unauthorized";
import { orderAccountPort, sharedAuthPort } from "@/lib/data";
import { editDraft, isDraftLocked } from "@/lib/order/draft";
import { rememberPhoneProof } from "@/lib/order/phone-proof";
import { draftPhoneProven, STEP_PATHS } from "@/lib/order/steps";
import { clearRefusal, handOffRefusal, peekRefusal, submitOrder } from "@/lib/order/submit";
import { maskPhone, normalizePhone } from "@fastgo/domain";
import { StepBusy } from "./busy";
import { StepCard, useAppChrome } from "./step-chrome";
import { markStepChange } from "./step-heading";
import { usePhoneState } from "./use-phone-state";
import { useOrderStep } from "./use-order-step";

/** The website centres the code in a card; the app's screen needs no frame. */
function Frame({ app, children }: { app: boolean; children: ReactNode }) {
  return app ? (
    <div className="text-center">
      <StepCard>{children}</StepCard>
    </div>
  ) : (
    <Card className="flex flex-col gap-4 p-8 text-center">{children}</Card>
  );
}

/**
 * W20 inside the order flow (CMD-03): the right code, then the order, exactly once (same
 * idempotency key). Mock: the code creates the light account for a guest, and a phone that already
 * has an account is asked to sign in. Api: the code gives the phone_check_id of the order, which
 * creates the guest's light account; a phone that has an account is refused there, then asked to
 * sign in. The order is sent only from the verified callback.
 */
export function OrderCodeStep({ heading }: { heading: ReactNode }) {
  const { draft, goTo } = useOrderStep("review");
  const locale = useLocale() as Locale;
  const router = useRouter();
  const app = useAppChrome();
  const started = useRef(false);

  const phone = draft ? normalizePhone(draft.sender.phone) : null;
  // The server refused the order for want of a proof: ask for the code whatever the account says,
  // or this step and W15 would send the customer to each other.
  const [demanded] = useState(() => peekRefusal() === "phoneNotVerified");
  useEffect(() => clearRefusal(), []);

  // Nothing to check here (no payment or CGV, answer pending, phone already proven): W15.
  const ready =
    draft != null &&
    phone != null &&
    draft.payment != null &&
    draft.termsAccepted &&
    (draft.payment !== "cashDelivery" || draft.freightPayerAccepted === true) &&
    draft.pendingSubmit == null &&
    !draftPhoneProven(draft);
  const account = usePhoneState(ready ? draft.sender.phone : null);
  const needsCode = ready && (account === "needsCode" || (demanded && account === "verified"));
  // "unavailable" goes back too: W15 says so and asks again at the click.
  const back =
    draft != null && (!ready || account === "unavailable" || (account === "verified" && !demanded));

  useEffect(() => {
    if (started.current) return;
    if (account === "signedOut") {
      window.location.assign(signInUrl(locale, window.location.pathname));
    } else if (back) {
      if (account === "unavailable") handOffRefusal("unavailable");
      goTo("review");
    }
  }, [account, back, goTo, locale]);

  /** No session any more: sign in, then back to W15, where the draft is (GH-143). */
  function toSignIn(): void {
    window.location.assign(signInUrl(locale, `/${locale}${STEP_PATHS.review}`));
  }

  // R101: this phone belongs to another account. Said only after the right code.
  const accountExists = (
    <div role="alert">
      <AccountExists
        fromOrder
        signInHref={`/${locale}/connexion?next=${encodeURIComponent(STEP_PATHS.review)}`}
      />
    </div>
  );

  async function placeOrder(verified: NonNullable<typeof draft>): Promise<ReactNode | void> {
    const result = await submitOrder(verified);
    if (result.status === "left") return;
    if (result.status === "created") {
      markStepChange();
      router.push(`/commander/confirmation?n=${result.code}`);
      return;
    }
    if (result.status === "signIn") return toSignIn();
    if (result.status === "refused" && result.error === "accountExists") return accountExists;
    // Refused (W15 shows why, and recalculates an expired price), lost (W15 offers the retry with
    // the same payload) or incomplete: W15 handles each.
    if (result.status === "refused") handOffRefusal(result.error);
    if (result.status === "unavailable") handOffRefusal("unavailable");
    goTo("review");
  }

  return (
    <div className="mx-auto flex w-full max-w-[480px] flex-col gap-4">
      <Frame app={app !== null}>
        {heading}
        {draft && phone && needsCode ? (
          <CodeVerification
            target={{ channel: "sms", value: phone }}
            maskedTarget={maskPhone(phone)}
            purpose="order"
            auth={{ port: sharedAuthPort(), purpose: "order" }}
            onVerified={async (checkId) => {
              started.current = true;
              if (checkId) rememberPhoneProof(phone, checkId);
              const claim = orderAccountPort().claimPhone({ name: draft.sender.name, phone });
              if (claim === "accountExists") return accountExists;
              const verified = editDraft(draft.idempotencyKey, (latest) => ({
                ...latest,
                verifiedPhone: phone,
              }));
              if (!verified) {
                if (isDraftLocked(draft.idempotencyKey)) return toSignIn();
                goTo("review");
                return;
              }
              return placeOrder(verified);
            }}
          />
        ) : (
          <StepBusy />
        )}
      </Frame>
    </div>
  );
}
