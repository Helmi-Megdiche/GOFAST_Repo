"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Field, Input, Ltr, Textarea } from "@fastgo/ui";
import { canDrawMap } from "@fastgo/ui/address";
import {
  ADDRESS_MAX,
  TEXT_LANGS,
  parseCoordinate,
  splitPoint,
  type PlaceDraft,
  type PlaceField,
} from "@/lib/settings";

// MapLibre needs the browser. Without its code, or without a map, the two fields are enough.
const StreetMap = dynamic(
  () => import("@fastgo/ui/address/street-map").catch(() => ({ default: () => null })),
  { ssr: false },
);

/**
 * FE-12: the address of the head office in three languages, and its point as two fields. Where a map can be drawn, a pin placed on it fills
 * the two fields, and typing in the fields moves the pin.
 */
export function PlaceFields({
  value,
  onChange,
  off,
  problem,
  register,
}: {
  value: PlaceDraft;
  onChange: (next: PlaceDraft) => void;
  off: boolean;
  problem: { field: PlaceField; message: string } | null;
  register: (field: PlaceField, node: HTMLElement | null) => void;
}) {
  const t = useTranslations("backoffice.settings.request");
  const [hasMap, setHasMap] = useState(false);
  useEffect(() => {
    let active = true;
    void canDrawMap().then((can) => {
      if (active) setHasMap(can);
    });
    return () => {
      active = false;
    };
  }, []);

  const lat = parseCoordinate(value.lat, 90);
  const lng = parseCoordinate(value.lng, 180);
  const pin = lat === null || lng === null ? null : { x: lng, y: lat };
  const error = (field: PlaceField) => (problem?.field === field ? problem.message : undefined);
  /** A pair copied from a map fills both fields. */
  const paste = (text: string): boolean => {
    const pair = splitPoint(text);
    if (pair) onChange({ ...value, ...pair });
    return pair !== null;
  };

  return (
    <div className="flex flex-col gap-3">
      <p className="text-2xs text-muted">{t("place.addressHint", { max: ADDRESS_MAX })}</p>
      {TEXT_LANGS.map((lang) => (
        <Field key={lang} label={t(`place.${lang}`)} required={!off} error={error(lang)}>
          <Textarea
            ref={(node) => register(lang, node)}
            lang={lang}
            dir={lang === "ar" ? "rtl" : "ltr"}
            rows={2}
            disabled={off}
            value={value[lang]}
            onChange={(e) => onChange({ ...value, [lang]: e.target.value })}
          />
        </Field>
      ))}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {(["lat", "lng"] as const).map((field) => (
          <Field key={field} label={t(`place.${field}`)} required={!off} error={error(field)}>
            <Input
              ref={(node) => register(field, node)}
              dir="ltr"
              inputMode="decimal"
              autoComplete="off"
              disabled={off}
              value={value[field]}
              onChange={(e) => onChange({ ...value, [field]: e.target.value })}
              onPaste={(e) => {
                if (field === "lat" && paste(e.clipboardData.getData("text"))) e.preventDefault();
              }}
              onBlur={() => {
                if (field === "lat" && value.lng.trim() === "") paste(value.lat);
              }}
            />
          </Field>
        ))}
      </div>
      <p className="text-2xs text-muted">
        {t.rich("place.pointHint", { pair: () => <Ltr>36.80650, 10.18150</Ltr> })}
      </p>
      {hasMap && !off ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-2xs text-muted">{t("place.mapHelp")}</p>
          <StreetMap
            label={t("place.mapLabel")}
            outline={null}
            bounds={null}
            marker={pin ? { position: pin, label: t("place.pin") } : null}
            onPin={(next) => onChange({ ...value, lat: next.y.toFixed(6), lng: next.x.toFixed(6) })}
            onReady={() => {}}
            onUnavailable={() => setHasMap(false)}
          />
        </div>
      ) : null}
    </div>
  );
}
