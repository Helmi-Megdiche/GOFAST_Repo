"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { maskPhone } from "@fastgo/domain";
import { Alert, Button, Card, Checkbox, Icon, Logo, Ltr } from "@fastgo/ui";
import { useLoader } from "@/components/account/use-loader";
import { Link } from "@/i18n/navigation";
import { AuthRequiredError } from "@/lib/api/errors";
import { signInUrl } from "@/lib/api/unauthorized";
import { labelsPort } from "@/lib/data";
import {
  labelCount,
  MAX_ORDERS,
  selection,
  toggle,
  toggleAll,
  type LabelOrder,
} from "@/lib/data/labels";
import type { Session } from "@/lib/data/session";
import { Barcode } from "./barcode";

type Problem = "nothingToLabel" | "changed" | "printFailed";

/**
 * P09 (MER8, PRO-06): choose the orders not picked up yet and print one A6 label per parcel. The
 * PDF is fetched first and then opened by a link the person presses, so no popup is blocked.
 */
export function LabelsView() {
  const t = useTranslations("parcelLabels");
  const locale = useLocale() as Locale;
  const { state, reload } = useLoader(
    (session) =>
      labelsPort()
        .listToLabel(session)
        .then((orders) => ({ session, orders })),
    "labels",
  );
  // null: as the screen opens, everything is ticked.
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [file, setFile] = useState<string | null>(null);
  const inFlight = useRef(false);
  const notice = useRef<HTMLDivElement>(null);
  const ready = useRef<HTMLDivElement>(null);
  const printer = useRef<HTMLDivElement>(null);

  // The blob URL is freed when another file replaces it, when the choice changes and on leaving.
  useEffect(() => {
    if (!file) return;
    ready.current?.querySelector("a")?.focus();
    return () => URL.revokeObjectURL(file);
  }, [file]);
  useEffect(() => {
    if (problem) notice.current?.focus();
  }, [problem]);

  async function print(session: Session, ids: string[]) {
    // One request per click: a second press while the first is out does nothing.
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    setFile(null);
    try {
      const result = await labelsPort().print(session, ids, locale);
      if (result.status === "ok") setFile(URL.createObjectURL(result.pdf));
      else {
        setProblem(result.status);
        reload();
      }
    } catch (error) {
      if (error instanceof AuthRequiredError) {
        window.location.assign(signInUrl(locale, window.location.pathname));
        return;
      }
      setProblem("printFailed");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function choose(next: Set<string>) {
    setPicked(next);
    setProblem(null);
    setFile(null);
  }

  if (state.status === "loading") {
    return (
      <p aria-busy="true" className="text-muted">
        {t("loading")}
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <Alert tone="error">
        <span className="flex flex-col items-start gap-2">
          {t("error.title")}
          <Button size="sm" variant="secondary" onClick={reload}>
            {t("error.retry")}
          </Button>
        </span>
      </Alert>
    );
  }

  const { session, orders } = state.data;
  const ids = selection(orders, picked);
  const count = labelCount(orders, ids);
  const first = orders.find((order) => order.id === ids[0]);
  const full = ids.length >= MAX_ORDERS;
  const all = ids.length === Math.min(orders.length, MAX_ORDERS);

  return (
    <div className="flex flex-col gap-4">
      {problem ? (
        <div ref={notice} tabIndex={-1}>
          <Alert tone={problem === "printFailed" ? "error" : "warning"}>
            <span className="flex flex-col items-start gap-2">
              {t(problem)}
              {problem === "printFailed" && ids.length > 0 ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    // This button goes away with the message: the focus moves to the busy one.
                    printer.current?.querySelector("button")?.focus();
                    void print(session, ids);
                  }}
                >
                  {t("retry")}
                </Button>
              ) : null}
            </span>
          </Alert>
        </div>
      ) : null}

      {orders.length === 0 ? (
        <Card className="flex flex-col items-start gap-3">
          <h2 className="text-h4">{t("emptyTitle")}</h2>
          <p className="text-muted">{t("emptyText")}</p>
          <Button as={Link} href="/commander">
            {t("order")}
          </Button>
        </Card>
      ) : (
        <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
          <Card className="flex min-w-0 flex-1 flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-h4">
                {t("toLabel", {
                  count: labelCount(
                    orders,
                    orders.map((o) => o.id),
                  ),
                })}
              </h2>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => choose(toggleAll(orders, picked))}
              >
                {t(all ? "clearAll" : "selectAll")}
              </Button>
            </div>
            {orders.length > MAX_ORDERS ? (
              <p className="text-sm text-muted">{t("cap", { max: MAX_ORDERS })}</p>
            ) : null}
            {/* Scrolls on its own, so the print button stays near the top of a long list. */}
            <ul
              aria-label={t("listLabel")}
              className="max-h-96 divide-y divide-line overflow-y-auto border-y border-line"
            >
              {orders.map((order) => (
                <OrderLine
                  key={order.id}
                  order={order}
                  checked={ids.includes(order.id)}
                  disabled={busy || (full && !ids.includes(order.id))}
                  onChange={() => choose(toggle(orders, picked, order.id))}
                />
              ))}
            </ul>
            <p className="flex flex-wrap gap-x-2 text-sm">
              <span className="font-medium">{t("format")}</span>
              <Ltr>{t("formatValue")}</Ltr>
            </p>
            <div ref={printer} className="self-start">
              <Button
                disabled={count === 0}
                aria-disabled={busy || undefined}
                aria-busy={busy || undefined}
                onClick={() => print(session, ids)}
              >
                <Icon name="print" />
                {busy ? t("preparing") : t("print", { count })}
              </Button>
            </div>
            <div ref={ready} role="status" className="flex flex-col items-start gap-2 empty:hidden">
              {file ? (
                <>
                  <p className="text-sm">{t("ready")}</p>
                  <Button
                    as="a"
                    href={file}
                    download="labels.pdf"
                    target="_blank"
                    rel="noopener"
                    variant="secondary"
                  >
                    {t("open")}
                  </Button>
                </>
              ) : null}
            </div>
          </Card>
          <Preview order={first} />
        </div>
      )}
    </div>
  );
}

function OrderLine({
  order,
  checked,
  disabled,
  onChange,
}: {
  order: LabelOrder;
  checked: boolean;
  disabled: boolean;
  onChange: () => void;
}) {
  const t = useTranslations("parcelLabels");
  const account = useTranslations("account");
  return (
    <li>
      <Checkbox
        className="py-3 [&_label]:cursor-pointer [&_label>span]:min-w-0 [&_label>span]:flex-1"
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        label={
          <span className="flex flex-wrap items-baseline justify-between gap-x-3">
            <span className="min-w-0 break-words">
              <Ltr mono>{order.code}</Ltr>
              <span className="block text-muted">
                <bdi>{order.name ?? account("closedName")}</bdi>
                {order.city ? (
                  <>
                    {" · "}
                    <bdi>{order.city}</bdi>
                  </>
                ) : null}
              </span>
            </span>
            <span className="font-medium">{t("parcels", { count: order.parcels })}</span>
          </span>
        }
      />
    </li>
  );
}

/** The label of the first selected parcel, as P09 draws it. The printed page is the API's PDF. */
function Preview({ order }: { order: LabelOrder | undefined }) {
  const t = useTranslations("parcelLabels.preview");
  const account = useTranslations("account");
  const phone = order?.phone ? maskPhone(order.phone) : "";
  return (
    <section aria-labelledby="label-preview" className="flex flex-col gap-2 lg:w-60">
      <h2 id="label-preview" className="text-xs font-semibold text-muted">
        {t("title")}
      </h2>
      {order ? (
        <div
          // Paper: the label is printed black on white in both modes.
          data-theme="light"
          className="flex w-full max-w-72 flex-col gap-2 rounded-lg border border-ink bg-surface p-4 break-words text-ink"
        >
          <div className="border-b border-line pb-2">
            <Logo className="h-7" />
          </div>
          <p className="text-xs text-muted">{t("recipient")}</p>
          <p className="font-semibold">
            <bdi>{order.name ?? account("closedName")}</bdi>
            {phone ? (
              <>
                {" · "}
                <Ltr>{phone}</Ltr>
              </>
            ) : null}
          </p>
          <p className="text-sm">
            <bdi>{order.address}</bdi>
          </p>
          {order.city ? (
            <p className="text-sm font-semibold">
              <bdi>{order.city}</bdi>
            </p>
          ) : null}
          <Barcode text={order.barcode} label={t("barcode", { code: order.barcode })} />
          <p className="text-center text-xs">
            <Ltr mono>{order.barcode}</Ltr>
          </p>
        </div>
      ) : (
        <p className="text-sm text-muted">{t("none")}</p>
      )}
    </section>
  );
}
