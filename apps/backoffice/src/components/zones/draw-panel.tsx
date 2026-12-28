"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Icon, Input, Ltr } from "@fastgo/ui";
import {
  MAX_CORNERS,
  MAX_DEGREES,
  NAME_FIELDS,
  formatCoordinate,
  outlineProblem,
  parseCoordinate,
  zoneName,
  type LngLat,
  type Locale,
  type ZoneForm,
  type ZoneOnMap,
} from "@/lib/zones";
import { useFocusAfterFailure } from "./use-focus-after-failure";
import { ZoneFields, type TakenNames } from "./zone-fields";
import type { Corner } from "./zone-map";

/** A coordinate as typed: the corner follows as soon as the text is a number, and a move on the map replaces the text. */
function Coordinate({
  axis,
  label,
  value,
  onChange,
}: {
  axis: "lat" | "lng";
  label: string;
  value: number;
  onChange: (value: number) => void;
}) {
  const [typed, setTyped] = useState<{ text: string; for: number } | null>(null);
  const text = typed && typed.for === value ? typed.text : formatCoordinate(value);
  const bad = parseCoordinate(text, axis) === null;
  return (
    <Input
      dir="ltr"
      inputMode="decimal"
      autoComplete="off"
      aria-label={label}
      aria-invalid={bad || undefined}
      data-bad={bad || undefined}
      className="min-w-0 px-2 text-sm"
      value={text}
      onChange={(e) => {
        const next = parseCoordinate(e.target.value, axis);
        setTyped({ text: e.target.value, for: next ?? value });
        if (next !== null) onChange(next);
      }}
    />
  );
}

/** The fields that add a corner by its coordinates. */
function AddCorner({ onAdd, full }: { onAdd: (point: LngLat) => void; full: boolean }) {
  const t = useTranslations("backoffice.zones.drawing");
  const [lat, setLat] = useState("");
  const [lng, setLng] = useState("");
  const [bad, setBad] = useState(false);
  const add = () => {
    const point = { lat: parseCoordinate(lat, "lat"), lng: parseCoordinate(lng, "lng") };
    if (point.lat === null || point.lng === null) return setBad(true);
    onAdd({ lat: point.lat, lng: point.lng });
    setBad(false);
    setLat("");
    setLng("");
  };
  const field = (value: string, set: (v: string) => void, label: string, short: string) => (
    <Field label={short}>
      <Input
        dir="ltr"
        inputMode="decimal"
        autoComplete="off"
        aria-label={label}
        value={value}
        onChange={(e) => set(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          add();
        }}
      />
    </Field>
  );
  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-2 gap-2">
        {field(lat, setLat, t("newLat"), t("lat"))}
        {field(lng, setLng, t("newLng"), t("lng"))}
      </div>
      {bad ? <Alert tone="error">{t("badCoordinate")}</Alert> : null}
      <Button variant="secondary" onClick={add} disabled={full}>
        {t("add")}
      </Button>
    </div>
  );
}

export function DrawPanel({
  zone,
  form,
  onForm,
  corners,
  onAdd,
  onMove,
  onRemove,
  onRemoveLast,
  onRestart,
  centerRef,
  busy,
  error,
  taken,
  outlineError,
  onSave,
  onCancel,
}: {
  /** The zone redrawn; null for a new one. */
  zone: ZoneOnMap | null;
  form: ZoneForm;
  onForm: (form: ZoneForm) => void;
  corners: readonly Corner[];
  onAdd: (point: LngLat) => void;
  onMove: (id: number, point: LngLat) => void;
  onRemove: (id: number) => void;
  onRemoveLast: () => void;
  onRestart: () => void;
  centerRef: RefObject<(() => LngLat) | null>;
  busy: boolean;
  error: string | null;
  taken: TakenNames | null;
  outlineError?: string;
  onSave: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations("backoffice.zones");
  const locale = useLocale() as Locale;
  const [tried, setTried] = useState(false);
  const panel = useRef<HTMLFieldSetElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const message = useRef<HTMLDivElement>(null);
  useFocusAfterFailure(busy, message, panel);
  // A refused outline and a failed write never show together.
  const refusedMessage = outlineError ?? error;
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);
  const problem = outlineProblem(corners);
  const full = corners.length >= MAX_CORNERS;
  // Shown as soon as it happens, and Save waits.
  const flagged = problem === "crossing" || problem === "tooWide";
  const n = (chunks: React.ReactNode) => <Ltr>{chunks}</Ltr>;

  const save = () => {
    setTried(true);
    const bad = panel.current?.querySelector<HTMLElement>("[data-bad]");
    if (bad) return bad.focus();
    if (problem || (!zone && NAME_FIELDS.some((field) => !form[field].trim()))) return;
    onSave();
  };

  return (
    <Card as="section" aria-labelledby="zones-drawing" className="flex min-w-0 flex-col gap-4">
      <fieldset ref={panel} disabled={busy} className="flex min-w-0 flex-col gap-4">
        <h2 id="zones-drawing" ref={heading} tabIndex={-1} className="text-h4">
          {zone
            ? t("drawing.redrawTitle", { name: zoneName(zone, locale) })
            : t("drawing.newTitle")}
        </h2>
        {zone ? null : (
          <ZoneFields form={form} onChange={onForm} showMissing={tried} taken={taken} withActive />
        )}
        <p className="text-sm text-muted">{t("drawing.help")}</p>
        {zone && !zone.points ? (
          <p className="text-sm text-muted">{t("drawing.replaced")}</p>
        ) : null}
        <p role="status" aria-live="polite" className="text-sm font-semibold">
          {t.rich("drawing.count", { count: corners.length, n })}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={onRemoveLast} disabled={!corners.length}>
            {t("drawing.removeLast")}
          </Button>
          <Button size="sm" variant="ghost" onClick={onRestart} disabled={!corners.length}>
            {t("drawing.restart")}
          </Button>
        </div>
        {corners.length ? (
          <ol
            aria-label={t("drawing.corners")}
            className="flex max-h-72 flex-col gap-3 overflow-y-auto p-1"
          >
            {corners.map((corner, i) => (
              <li key={corner.id} className="flex flex-col gap-1">
                <span className="text-xs font-medium">
                  {t.rich("drawing.corner", { n: () => <Ltr>{i + 1}</Ltr> })}
                </span>
                <span className="grid grid-cols-[1fr_1fr_auto] gap-2">
                  <Coordinate
                    axis="lat"
                    label={t("drawing.latOf", { n: i + 1 })}
                    value={corner.lat}
                    onChange={(lat) => onMove(corner.id, { lat, lng: corner.lng })}
                  />
                  <Coordinate
                    axis="lng"
                    label={t("drawing.lngOf", { n: i + 1 })}
                    value={corner.lng}
                    onChange={(lng) => onMove(corner.id, { lng, lat: corner.lat })}
                  />
                  <Button
                    variant="ghost"
                    className="size-11 px-0"
                    aria-label={t("drawing.remove", { n: i + 1 })}
                    onClick={() => onRemove(corner.id)}
                  >
                    <Icon name="x" size="sm" />
                  </Button>
                </span>
              </li>
            ))}
          </ol>
        ) : null}
        <AddCorner onAdd={onAdd} full={full} />
        <Button
          variant="ghost"
          className="h-auto! min-h-11 py-2 whitespace-normal!"
          disabled={full}
          onClick={() => {
            const center = centerRef.current?.();
            if (center) onAdd(center);
          }}
        >
          <Icon name="plus" size="sm" />
          {t("drawing.addCenter")}
        </Button>
        {flagged ? (
          <Alert tone="error">{t(`drawing.${problem}`, { max: MAX_DEGREES })}</Alert>
        ) : null}
        {tried && (problem === "tooFew" || problem === "tooMany") ? (
          <Alert tone="error">{t(`drawing.${problem}`)}</Alert>
        ) : null}
        {refusedMessage ? (
          <div ref={message} tabIndex={-1}>
            <Alert tone="error">{refusedMessage}</Alert>
          </div>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            {t("form.cancel")}
          </Button>
          <Button data-save onClick={save} disabled={busy || flagged} aria-busy={busy}>
            {busy ? t("form.saving") : t("form.save")}
          </Button>
        </div>
      </fieldset>
    </Card>
  );
}
