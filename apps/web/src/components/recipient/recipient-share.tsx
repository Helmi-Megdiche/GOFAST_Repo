"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Input } from "@fastgo/ui";
import { DateTime } from "@/components/money";
import { ordersPort } from "@/lib/data";
import type { RecipientLinkView } from "@/lib/data/recipient-links";
import { whenStyle } from "./tunis-day";

type Step =
  | { kind: "idle" }
  | { kind: "locating" }
  | { kind: "ready"; lat: number; lng: number; accuracyM: number }
  | { kind: "denied" }
  | { kind: "unsupported" };

type Message = "landmarkSaved" | "ended" | "error" | null;

/**
 * SUI-03 (D2): the recipient shares where they are. A tap asks the browser for the position (never before), the recipient
 * confirms, and the optional note goes in the same PATCH. A refused permission is a message, not a crash: the note can still be sent.
 */
export function RecipientShare({
  token,
  link,
  onLink,
}: {
  token: string;
  link: RecipientLinkView;
  onLink: (link: RecipientLinkView) => void;
}) {
  const t = useTranslations("recipientLink.share");
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [landmark, setLandmark] = useState(link.landmark ?? "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message>(null);

  function locate() {
    setMessage(null);
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setStep({ kind: "unsupported" });
      return;
    }
    setStep({ kind: "locating" });
    navigator.geolocation.getCurrentPosition(
      (pos) =>
        setStep({
          kind: "ready",
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracyM: Math.min(100_000, Math.round(pos.coords.accuracy)),
        }),
      () => setStep({ kind: "denied" }),
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 0 },
    );
  }

  async function send(withPosition: boolean) {
    setBusy(true);
    setMessage(null);
    const trimmed = landmark.trim();
    const result = await ordersPort().updateRecipientLink(token, {
      ...(withPosition && step.kind === "ready"
        ? { position: { lat: step.lat, lng: step.lng, accuracyM: step.accuracyM } }
        : {}),
      // The note goes with the position, or alone; an unchanged note is not sent again.
      ...(withPosition || trimmed !== (link.landmark ?? "") ? { landmark: trimmed } : {}),
    });
    setBusy(false);
    if (result.status === "found") {
      onLink(result.link);
      setMessage(withPosition ? null : "landmarkSaved");
      if (withPosition) setStep({ kind: "idle" });
    } else if (result.status === "refused" && result.reason === "orderEnded") setMessage("ended");
    else setMessage("error");
  }

  const noteChanged = landmark.trim() !== (link.landmark ?? "");

  return (
    <Card className="flex flex-col gap-3" data-testid="share-position">
      <h2 className="font-semibold">{t("title")}</h2>
      <p className="text-sm text-muted">{t("hint")}</p>

      {step.kind === "ready" ? (
        <p role="status" className="text-sm">
          {t.rich("found", { m: () => <span dir="ltr">{step.accuracyM}</span> })}
        </p>
      ) : null}
      {step.kind === "locating" ? (
        <p role="status" className="text-sm">
          {t("locating")}
        </p>
      ) : null}
      {step.kind === "denied" ? <Alert tone="warning">{t("denied")}</Alert> : null}
      {step.kind === "unsupported" ? <Alert tone="warning">{t("unsupported")}</Alert> : null}
      {message === "ended" ? <Alert tone="warning">{t("ended")}</Alert> : null}
      {message === "error" ? <Alert tone="error">{t("error")}</Alert> : null}
      {message === "landmarkSaved" ? <p role="status">{t("landmarkSaved")}</p> : null}
      {message === null && link.positionSharedAtUtc && step.kind === "idle" ? (
        <p role="status" className="text-sm font-semibold">
          {t.rich("shared", {
            time: () => (
              <DateTime
                value={link.positionSharedAtUtc!}
                style={whenStyle(link.positionSharedAtUtc!)}
              />
            ),
          })}
        </p>
      ) : null}

      <Field label={t("landmarkLabel")}>
        <Input
          name="landmark"
          value={landmark}
          maxLength={300}
          placeholder={t("landmarkPlaceholder")}
          onChange={(event) => setLandmark(event.target.value)}
        />
      </Field>

      {step.kind === "ready" ? (
        <Button type="button" fullWidth disabled={busy} onClick={() => void send(true)}>
          {t("confirm")}
        </Button>
      ) : (
        <Button
          type="button"
          fullWidth
          disabled={busy || step.kind === "locating"}
          onClick={locate}
        >
          {t("button")}
        </Button>
      )}
      {step.kind !== "ready" && noteChanged ? (
        <Button
          type="button"
          variant="secondary"
          fullWidth
          disabled={busy}
          onClick={() => void send(false)}
        >
          {t("saveLandmark")}
        </Button>
      ) : null}
    </Card>
  );
}
