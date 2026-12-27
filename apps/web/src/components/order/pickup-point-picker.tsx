"use client";

import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslations } from "next-intl";
import { Button, Field, RadioCard, Select } from "@fastgo/ui";
import { useLoader } from "@/components/account/use-loader";
import { merchantPort } from "@/lib/data";
import type { PickupPoint } from "@/lib/data/team";
import { useSession } from "@/lib/data/use-session";
import type { AddressDraft } from "@/lib/order/draft";
import { samePin } from "@fastgo/domain";
import { addressDraftFromSaved } from "@/lib/order/saved";
import type { useSavedFill } from "./use-saved-fill";

const OTHER = "other";
/** Past this many points, cards take too much of the step: a list, as on the import page. */
const MAX_CARDS = 6;

type Props = {
  address: AddressDraft;
  landmark: string;
  /** False when the saved draft is not what this tab shows: another tab wrote it, nothing fills itself. */
  mayPrefill: () => boolean;
  /** The person is in the address or landmark field: a fill now would mix with what they type. */
  inAddress: () => boolean;
  /** Fill the step's address and landmark. */
  onFill: (address: AddressDraft, landmark: string) => void;
  /** The step's picks, shared with its saved addresses: a later one of either wins. */
  picking: Pick<ReturnType<typeof useSavedFill>, "begin" | "busy">;
  /** "Another address" was chosen; `focus` is false while the arrow keys walk the choices. */
  onOther: (focus: boolean) => void;
};

/**
 * A signed-in merchant picks one of the company's pickup points on W11 (PRO-03, EX12). Nothing is
 * rendered or asked for anybody else.
 */
export function PickupPointPicker(props: Props) {
  const session = useSession();
  if (session?.kind !== "merchant") return null;
  // Keyed: another account starts from nothing.
  return <Picker key={session.accountId} {...props} />;
}

/**
 * The draft gets a copy of the text and the pin, never the point id (RV-24). So which point is chosen
 * is read from the address itself: the points with the same text and landmark, the one with the same
 * pin first.
 */
function Picker({ address, landmark, mayPrefill, inAddress, onFill, picking, onOther }: Props) {
  const t = useTranslations("order.pickupPoints");
  const { state, reload } = useLoader(
    (session) => merchantPort().listPoints(session),
    "order-pickup-points",
  );
  /** Tells apart two points with the same address. */
  const [lastPicked, setLastPicked] = useState<string | null>(null);
  /** A pick whose zone check has not answered yet. */
  const [pending, setPending] = useState<string | null>(null);
  const [choseOther, setChoseOther] = useState(false);
  const picks = useRef(0);
  const prefilled = useRef(false);
  const arrows = useRef(false);
  const latest = useRef({ address, landmark });
  useEffect(() => {
    latest.current = { address, landmark };
  }, [address, landmark]);

  // A pick still waiting when the picker goes (another account) fills nothing.
  useEffect(
    () => () => {
      picks.current += 1;
    },
    [],
  );

  /** `byItself`: the default point, which nobody chose. */
  function pick(point: PickupPoint, byItself = false) {
    const run = ++picks.current;
    const latestPick = picking.begin();
    const before = latest.current;
    setLastPicked(point.id);
    setChoseOther(false);
    // Already the address, pin included: its délégation stays.
    if (
      before.address.text === point.text &&
      before.landmark === point.landmark &&
      samePin(before.address.pin, point.pin)
    ) {
      setPending(null);
      return;
    }
    setPending(point.id);
    // A pin decides the délégation (R201): the address field checks it.
    void addressDraftFromSaved(point.text, point.landmark, point.pin).then((next) => {
      // A later pick wins.
      if (run !== picks.current) return;
      setPending(null);
      // A saved address picked since.
      if (!latestPick()) return;
      if (byItself && inAddress()) return;
      // So does what was typed while the zone was checked.
      const now = latest.current;
      if (now.address.text !== before.address.text || now.landmark !== before.landmark) return;
      latest.current = { address: next, landmark: point.landmark };
      // In one step with the look at the focus above: someone who enters the field right after it
      // must find the text already there, not see it arrive under what they type.
      flushSync(() => onFill(next, point.landmark));
    });
  }

  const points = state.status === "ready" ? state.data : [];
  const first = points.length === 1 ? points[0] : points.find((p) => p.isDefault);

  // The company's one point, or else its default one, fills an untouched address, once.
  useEffect(() => {
    if (state.status !== "ready" || prefilled.current) return;
    prefilled.current = true;
    const { address: at, landmark: mark } = latest.current;
    const untouched = !at.text && !mark && !at.zoneId && !at.pin && !at.confirmed;
    if (first && untouched && !choseOther && !picking.busy() && !inAddress() && mayPrefill())
      pick(first, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.status]);

  if (state.status === "error") {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-muted">
          {t("failed")}
        </p>
        <Button type="button" variant="secondary" size="sm" onClick={reload}>
          {t("retry")}
        </Button>
      </div>
    );
  }
  if (points.length === 0) return null;

  const matches = points.filter((p) => p.text === address.text && p.landmark === landmark);
  const typed = address.text !== "" || landmark !== "" || address.pin != null;
  const selected =
    pending ??
    (
      matches.find((p) => p.id === lastPicked) ??
      matches.find((p) => samePin(p.pin, address.pin)) ??
      matches[0]
    )?.id ??
    (typed || choseOther ? OTHER : null);

  function choose(value: string) {
    const point = points.find((p) => p.id === value);
    if (point) return pick(point);
    if (value !== OTHER) return;
    picks.current += 1;
    picking.begin();
    const wasPoint = selected !== null && selected !== OTHER;
    setPending(null);
    setChoseOther(true);
    // An address typed by hand stays; a point's address is cleared to type another one.
    if (wasPoint) onOther(!arrows.current);
  }

  // Arrow keys select as they move: taking the focus then would trap the keyboard.
  const keys = {
    onKeyDown: (event: { key: string }) => {
      arrows.current = event.key.startsWith("Arrow");
    },
    onPointerDown: () => {
      arrows.current = false;
    },
  };

  if (points.length > MAX_CARDS) {
    const point = points.find((p) => p.id === selected);
    return (
      <div className="flex min-w-0 flex-col gap-2" {...keys}>
        <Field label={t("legend")}>
          <Select value={selected ?? ""} onChange={(event) => choose(event.target.value)}>
            {selected === null ? <option value="">{t("placeholder")}</option> : null}
            {points.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
            <option value={OTHER}>{t("other")}</option>
          </Select>
        </Field>
        {point ? (
          <p className="text-sm break-words text-muted">
            <bdi>{point.text}</bdi>
            {point.landmark ? (
              <>
                {" · "}
                <bdi>{point.landmark}</bdi>
              </>
            ) : null}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <fieldset className="min-w-0" {...keys}>
      <legend className="mb-2 text-sm font-semibold">{t("legend")}</legend>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {points.map((point) => (
          <RadioCard
            key={point.id}
            name="pickup-point"
            value={point.id}
            checked={selected === point.id}
            onChange={() => choose(point.id)}
            title={<bdi className="wrap-anywhere">{point.label}</bdi>}
            description={
              <span className="wrap-anywhere">
                <bdi>{point.text}</bdi>
                {point.landmark ? (
                  <>
                    {" · "}
                    <bdi>{point.landmark}</bdi>
                  </>
                ) : null}
              </span>
            }
          />
        ))}
        <RadioCard
          name="pickup-point"
          value={OTHER}
          checked={selected === OTHER}
          onChange={() => choose(OTHER)}
          // Alone on its row: the full width, not half a row left empty.
          className={points.length % 2 === 0 ? "sm:col-span-2" : undefined}
          title={t("other")}
          description={t("otherHint")}
        />
      </div>
    </fieldset>
  );
}
