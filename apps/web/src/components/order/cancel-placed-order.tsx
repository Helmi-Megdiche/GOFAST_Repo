"use client";

import { useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, cn, Dialog } from "@fastgo/ui";
import { Money } from "@/components/money";
import { Link } from "@/i18n/navigation";
import {
  acceptanceOf,
  type CancelOffer,
  type CancelRecord,
  type CancellableOffer,
} from "@/lib/data/cancel-option";
import { leaveForSignInOnce, signInUrl } from "@/lib/api/unauthorized";
import { ordersPort, profilePort } from "@/lib/data";
import { featureAvailable } from "@/components/account/feature-available";
import { AuthRequiredError, ServerError } from "@/lib/api/errors";
import { NetworkError } from "@/lib/data/orders";
import { getSession } from "@/lib/data/session";
import { useSession } from "@/lib/data/use-session";
import { ORDER_SPACES } from "@/lib/account/order-space";

type Problem = "claimOnly" | "notCancellable" | "network" | null;

/**
 * CMD-08 (R212, T06): cancel a placed order, on C03 and on W16. `offer` is what the page read,
 * with the only amount the dialog may name. The server decides again at confirm time, so a stale
 * page is corrected, never trusted:
 * - the dialog shows the fee line **before** the client confirms, and the cancel sends the fee
 *   that dialog showed (none, applies, backOfficeDecides) with, for `applies`, the amount it
 *   named, so a different fee or amount now is refused (RV-05, #152);
 * - a fee that appeared since (the driver arrived) re-opens the dialog with the fee line, and the
 *   button keeps opening with it until the page reads the order again (RV-37);
 * - after the pickup there is no cancel button, only a claim.
 * `onChanged` asks the page to read the order again. `guarded`: the page is behind the account guard (C03), which leaves for
 * sign-in by itself when the session ends; W16 has no guard.
 */
export function CancelPlacedOrder({
  code,
  offer,
  guarded = false,
  look = "button",
  onChanged,
}: {
  code: string;
  offer: CancelOffer;
  guarded?: boolean;
  /** `row`: one line of the card of actions (C03). `link`: a quiet text (W16). */
  look?: "button" | "row" | "link";
  onChanged: () => void;
}) {
  const t = useTranslations("orders.cancel");
  const locale = useLocale();
  // Each space claims in its own pages (ESP-06).
  const { claims } = ORDER_SPACES[useSession()?.kind === "merchant" ? "merchant" : "customer"];
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<CancellableOffer>({
    option: "free",
    travelFeesMillimes: null,
  });
  const [changed, setChanged] = useState(false);
  // The last `feeRequired` offer, and the page read it replaced: a newer page read wins over it.
  const [refused, setRefused] = useState<{ read: CancelOffer; offer: CancellableOffer } | null>(
    null,
  );
  const [problem, setProblem] = useState<Problem>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  // N9: the claims page says "not available" while the feature is off, so no link to it.
  const claimPath = `${claims}/nouvelle`;
  const claim = featureAvailable(profilePort(), "claims") ? (
    <Link
      href={{ pathname: claimPath, query: { commande: code } }}
      className="font-semibold text-orange-dark underline"
    >
      {t("claim")}
    </Link>
  ) : null;

  if (offer.option === "claimOnly" || problem === "claimOnly") {
    // A line of the card, and not a coloured box: nothing went wrong here.
    if (look === "row")
      return (
        <p className="flex flex-col gap-1 px-[18px] py-3 text-sm text-muted">
          {t("claimOnly")}
          {claim}
        </p>
      );
    return (
      <Alert tone="info" className="max-w-full">
        <span className="flex min-w-0 flex-col gap-1">
          {t("claimOnly")}
          {claim}
        </span>
      </Alert>
    );
  }
  if (problem === "notCancellable")
    return (
      <Alert tone="warning" className="max-w-full">
        {t("notCancellable")}
      </Alert>
    );
  if (offer.option === "none") return null;
  const cancellable = offer;

  async function confirm() {
    if (busyRef.current) return; // a double click sends one cancel (R202)
    const session = getSession();
    if (!session) return;
    busyRef.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const result = await ordersPort().cancelOrder(session, code, acceptanceOf(shown));
      if (result.status === "feeRequired") {
        // The order changed since the page was read: show the fee, ask again.
        setShown(result.offer);
        setRefused({ read: offer, offer: result.offer });
        setChanged(true);
        setOpen(true);
      } else if (result.status === "claimOnly" || result.status === "notCancellable") {
        setProblem(result.status);
      }
      if (result.status !== "feeRequired") onChanged();
    } catch (error) {
      if (error instanceof AuthRequiredError) {
        // The session is gone: sign in again and come back to this page.
        const here = window.location.pathname + window.location.search;
        if (guarded) leaveForSignInOnce(locale, here);
        else window.location.assign(signInUrl(locale, here));
        return;
      }
      if (!(error instanceof NetworkError || error instanceof ServerError)) throw error;
      // A cut or a server error: the cancel may have gone through, so read the order again.
      setProblem("network");
      onChanged();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  // The cancellation fee line, then the travel fees of the failed pickups, apart from it (R505, T43).
  function offerLine() {
    // "Free" only speaks of the cancellation fee once travel fees may be left to pay.
    if (shown.option === "free")
      return shown.travelFeesMillimes === 0 ? t("free") : t("freeApartFromTravel");
    // Who decides is GOFAST: no cancellation amount, only the travel fees below.
    if (shown.option === "mayHaveFee") return t("mayHaveFee");
    const { feeMillimes } = shown;
    return t.rich("withFee", { fee: () => <Money millimes={feeMillimes} /> });
  }

  function travelLine() {
    const fees = shown.travelFeesMillimes;
    // Unknown: said without an amount. With `mayHaveFee` the line above says it already.
    if (fees === null) return shown.option === "mayHaveFee" ? null : t("travelUnknown");
    if (fees === 0) return null;
    return t.rich("travelFees", { fee: () => <Money millimes={fees} /> });
  }
  const travel = travelLine();

  return (
    <div className="min-w-0">
      <div
        className={cn(
          "flex flex-col gap-2",
          look === "link" ? "items-center" : look === "button" && "items-start",
        )}
      >
        <Button
          variant={look === "row" ? "row" : look === "link" ? "ghost" : "secondary"}
          className={
            look === "row"
              ? "text-danger"
              : look === "link"
                ? "border-transparent text-danger underline"
                : undefined
          }
          aria-disabled={busy || undefined}
          onClick={() => {
            if (busy) return;
            setShown(refused?.read === offer ? refused.offer : cancellable);
            setChanged(false);
            setProblem(null);
            setOpen(true);
          }}
        >
          {busy ? t("canceling") : t("button")}
        </Button>
        {problem === "network" ? <Alert tone="error">{t("network")}</Alert> : null}
      </div>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={t("title")}
        actions={
          <>
            <Button type="submit" variant="ghost" autoFocus>
              {t("keep")}
            </Button>
            <Button type="submit" variant="danger" onClick={() => void confirm()}>
              {t("confirm")}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2">
          {changed ? <p className="font-semibold text-ink">{t("changed")}</p> : null}
          <p>{offerLine()}</p>
          {travel ? <p>{travel}</p> : null}
        </div>
      </Dialog>
    </div>
  );
}

/** What a canceled order says: the title, and the fee line the cancel recorded (none, applies, backOfficeDecides). */
export function CanceledNotice({
  cancel,
  titled = true,
}: {
  cancel: CancelRecord | null;
  /** false where the page's own heading already says it (W16). */
  titled?: boolean;
}) {
  const t = useTranslations("orders.cancel");
  // not expected to be null: the server stores the record with every cancel
  const feeLine = () => {
    if (!cancel) return null;
    if (cancel.fee === "applies") {
      const { feeMillimes } = cancel;
      return t.rich("canceled.applies", { fee: () => <Money millimes={feeMillimes} /> });
    }
    if (cancel.travelFeesMillimes === 0) return t("canceled.none");
    if (cancel.fee === "none") return t("canceled.noneApartFromTravel");
    // The travel line below says it with the amount.
    return cancel.travelFeesMillimes === null ? t("canceled.backOfficeDecides") : null;
  };
  // R505, T43: the fees of the failed pickups are billed apart from the cancellation fee.
  const travelLine = () => {
    if (!cancel || cancel.travelFeesMillimes === 0) return null;
    const { travelFeesMillimes } = cancel;
    if (travelFeesMillimes === null)
      return cancel.fee === "backOfficeDecides" ? null : t("travelUnknown");
    return t.rich("canceled.travelFees", { fee: () => <Money millimes={travelFeesMillimes} /> });
  };
  const lines = [feeLine(), travelLine()].filter((line) => line !== null);
  if (!titled && lines.length === 0) return null;
  return (
    <Alert tone="info">
      <span className="flex flex-col gap-1">
        {titled ? <b>{t("canceled.title")}</b> : null}
        {/* One element: rich text is several nodes, and each would be its own flex item (S4). */}
        {lines.map((line, i) => (
          <span key={i}>{line}</span>
        ))}
      </span>
    </Alert>
  );
}
