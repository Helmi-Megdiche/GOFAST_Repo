import { useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { Alert, Button } from "@fastgo/ui";
import { Time } from "@/components/format";
import { useMissions } from "@/components/missions-provider";
import { missionPort, type AgentRefusal, type AgentValidation } from "@/lib/data";

const ERRORS = {
  offline: "offline",
  sessionEnded: "sessionEnded",
  illegalMove: "notArrived",
  notFound: "notArrived",
  unavailable: "unavailable",
} as const satisfies Record<AgentRefusal, string>;

/**
 * LIV-07, R401, T15: an agent validates the hand-over by phone. Not asked, asked (waiting), validated. No phone number and no call
 * button: the cahier gives no number. The state comes from the mission item, so it is there again after leaving or reloading.
 */
export function AgentPanel({
  missionId,
  parcelId,
  locked,
  validation,
  refused,
  onAsked,
}: {
  missionId: string;
  parcelId: string;
  /** The parcel is locked after wrong codes (R401), else the level asks for the code (COD, or a declared value above the threshold). */
  locked: boolean;
  validation: AgentValidation | null;
  /** The server refused the proof for lack of a validation: ask again. */
  refused: boolean;
  onAsked: (validation: AgentValidation) => void;
}) {
  const t = useTranslations("driverApp.deliveryProof.agent");
  const tc = useTranslations("driverApp.code");
  const { noteServerTime, refresh, learned } = useMissions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AgentRefusal | null>(null);
  // A second tap before the screen shows "busy" must not ask twice.
  const asking = useRef(false);
  const validated = validation !== null && validation.validatedAt !== null;

  async function ask() {
    if (asking.current) return;
    asking.current = true;
    setBusy(true);
    setError(null);
    try {
      const out = await missionPort().requestAgentValidation(missionId, parcelId);
      noteServerTime(out.serverNow);
      if (out.ok) {
        onAsked(out.validation);
        // Kept for a reopen without network, though the read may fail.
        learned((known) =>
          known.map((m) =>
            m.id === missionId
              ? {
                  ...m,
                  items: m.items.map((item) =>
                    item.parcelId === parcelId
                      ? { ...item, agentValidation: out.validation }
                      : item,
                  ),
                }
              : m,
          ),
        );
        void refresh();
      } else setError(out.reason);
    } catch {
      setError("unavailable");
    } finally {
      asking.current = false;
      setBusy(false);
    }
  }

  const askButton = (label: string) => (
    <Button
      type="button"
      variant="secondary"
      fullWidth
      className="mt-3"
      disabled={busy}
      onClick={() => void ask()}
    >
      {busy ? t("asking") : label}
    </Button>
  );

  return (
    <div className="flex flex-col gap-2">
      {/* One status element in every state, so a screen reader hears each change. */}
      <Alert tone={validated ? "success" : "warning"} className="text-start">
        {validated ? (
          <p className="font-semibold">{t("validated")}</p>
        ) : validation !== null ? (
          <>
            <p className="font-semibold">{t("waiting")}</p>
            <p className="mt-1">
              {t.rich("askedAt", { time: () => <Time value={validation.requestedAt} /> })}
            </p>
          </>
        ) : (
          <>
            <p>{refused ? t("refused") : locked ? t("locked") : tc("agentOnly")}</p>
            {error === null ? askButton(t("ask")) : null}
          </>
        )}
      </Alert>
      {error === null || validation !== null ? null : (
        <Alert tone="error" className="text-start">
          <p>{t(ERRORS[error])}</p>
          {askButton(t("retry"))}
        </Alert>
      )}
    </div>
  );
}
