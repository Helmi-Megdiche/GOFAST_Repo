"use client";

import dynamic from "next/dynamic";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Field } from "@fastgo/ui";
import {
  pinToCheck,
  samePin,
  typedAddress,
  withPinText,
  type LocatedAddress,
} from "@fastgo/domain";
import {
  AddressCombobox,
  PinMapFrame,
  PinMapNotLoaded,
  SEARCH_TIMEOUT_MS,
  useLocatedAddress,
  useSuggestionPick,
} from "@fastgo/ui/address";
import { checkZone, loadOutlines, searchAddresses } from "@/lib/address";
import { createApiClient } from "@/lib/api";
import { useSession } from "../session";
import { ZoneSelect } from "./order-form-fields";

// MapLibre needs the browser.
const PinMap = dynamic(
  () => import("@fastgo/ui/address/pin-map").catch(() => ({ default: PinMapNotLoaded })),
  {
    ssr: false,
    loading: () => <PinMapFrame staff />,
  },
);

/**
 * CMD-02: one address of the phone order: the street with suggested places, the délégation and an optional pin on the street map. The
 * search, the map and the zone check only help: without them the street and the délégation are enough. `children` is the landmark field.
 */
export function PartyAddress({
  label,
  value,
  onChange,
  zones,
  error,
  zoneError,
  blocked,
  children,
}: {
  label: string;
  value: LocatedAddress;
  onChange: (next: LocatedAddress) => void;
  zones: { id: string; label: string }[];
  error?: string;
  zoneError?: string;
  /** No customer yet, or a frozen form (R202): nothing here may change the street or the pin. */
  blocked: boolean;
  children: ReactNode;
}) {
  const t = useTranslations("order.address");
  const service = useTranslations("order.service");
  const apiErrors = useTranslations("apiErrors");
  const { client } = useSession();
  // The search gives up sooner than the rest.
  const [searchClient] = useState(() => createApiClient({ timeoutMs: SEARCH_TIMEOUT_MS }));

  // What a late answer reads: a disabled fieldset does not stop the map, and a check or a pick may land once the form is frozen.
  const state = useRef({ value, blocked });
  useLayoutEffect(() => {
    state.current = { value, blocked };
  });
  const change = (next: LocatedAddress) => {
    const { value: now, blocked: held } = state.current;
    if (held && (next.text !== now.text || !samePin(next.pin, now.pin))) return;
    onChange(next);
  };

  const { pick, place, hold, suggest, status, checkFailed, retryCheck } = useLocatedAddress({
    value,
    onChange: change,
    checkZone: (address) => checkZone(client, address),
  });
  const suggestion = useSuggestionPick(value.text, hold, (found, hasMap) => {
    if (!state.current.blocked) suggest(found, hasMap);
  });

  return (
    <div className="group/address flex flex-col gap-4">
      <Field label={label} required error={error}>
        <AddressCombobox
          value={value.text}
          autoComplete="off"
          hasMap={suggestion.hasMap}
          onType={(text) => change(typedAddress(value, text))}
          onPick={suggestion.pick}
          onBlur={() => {
            const next = withPinText(value);
            if (next !== value) change(next);
          }}
          search={(text, signal) => searchAddresses(searchClient, text, signal)}
          delegationName={(id) => zones.find((zone) => zone.id === id)?.label ?? ""}
        />
      </Field>
      {children}
      <Field label={t("delegation")} required error={zoneError}>
        <ZoneSelect
          zones={zones}
          placeholder={t("delegationPlaceholder")}
          value={value.zoneId ?? ""}
          onChange={(zoneId) => {
            suggestion.forget();
            pick(zoneId);
          }}
        />
      </Field>
      <p
        role="status"
        className={
          status === null
            ? "sr-only"
            : `text-xs font-medium ${status === "outOfZone" ? "text-danger" : "text-success"}`
        }
      >
        {status ? t(status) : ""}
      </p>
      {checkFailed ? (
        <Alert tone="error">
          <div className="flex flex-col items-start gap-2">
            <span>
              {checkFailed === "limited" ? apiErrors("TOO_MANY_ATTEMPTS") : t("checkFailed")}
            </span>
            <Button type="button" variant="secondary" size="sm" onClick={retryCheck}>
              {service("retry")}
            </Button>
          </div>
        </Alert>
      ) : null}
      <div inert={blocked} className="[&[inert]_[data-testid=street-map]]:opacity-60">
        <PinMap
          staff
          label={label}
          toCheck={pinToCheck(value)}
          zoneId={value.zoneId}
          pin={value.pin}
          onPin={(pin) => {
            if (!state.current.blocked) place(pin);
          }}
          suggested={value.suggested}
          onMap={suggestion.onMap}
          loadOutlines={() => loadOutlines(client)}
        />
      </div>
    </div>
  );
}
