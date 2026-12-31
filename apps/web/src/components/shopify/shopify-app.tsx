"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Badge, Button, Card, Dialog, Logo, Ltr } from "@fastgo/ui";
import type { Catalog } from "@/lib/data/ports";
import {
  createShopifyApi,
  ShopifyApiError,
  ShopifyUnavailableError,
  type ShopifyApi,
  type ShopifyOrder,
  type ShopifyShop,
} from "@/lib/shopify/api";
import { ConnectForm } from "./connect-form";
import { needsSomebody, OrderCard } from "./order-card";
import { SettingsForm } from "./settings-form";

type Failure = "outside" | "blocked" | "session" | "off" | "tooMany" | "network" | "failed";
type Data = { shop: ShopifyShop; orders: ShopifyOrder[]; cursor: string | null };

/** Shopify opens the page with `host`: without it somebody came here on their own. */
const unavailable = (): Failure =>
  new URLSearchParams(window.location.search).has("host") ? "blocked" : "outside";

function failureOf(error: unknown): Failure {
  if (error instanceof ShopifyUnavailableError) return unavailable();
  if (!(error instanceof ShopifyApiError)) return "network";
  return error.status === 401
    ? "session"
    : error.status === 503
      ? "off"
      : error.status === 429
        ? "tooMany"
        : "failed";
}

/** The orders, as many as were on the screen, a page at a time. */
async function listed(api: ShopifyApi, count: number) {
  const { items, next_cursor } = await api.listOrders();
  const all = [...items];
  let cursor = next_cursor;
  while (cursor && all.length < count) {
    const next = await api.listOrders({ cursor });
    all.push(...next.items);
    cursor = next.next_cursor;
  }
  return { items: all, next_cursor: cursor };
}

/** PRO-08: the page of the app inside the Shopify admin. */
export function ShopifyApp() {
  const t = useTranslations("shopifyApp");
  const locale = useLocale();
  const api = useMemo(() => createShopifyApi({ locale }), [locale]);
  const [data, setData] = useState<Data | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [stale, setStale] = useState(false);
  const [zones, setZones] = useState<Catalog["zones"] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const noticeRef = useRef<HTMLDivElement>(null);
  const shown = useRef(0);
  // Only the answer asked last is shown.
  const asked = useRef(0);

  const load = useCallback(async () => {
    const turn = ++asked.current;
    try {
      const shop = await api.getShop();
      const page = shop.connection
        ? await listed(api, shown.current)
        : { items: [], next_cursor: null };
      if (turn !== asked.current) return;
      shown.current = page.items.length;
      setData({ shop, orders: page.items, cursor: page.next_cursor });
      setFailure(null);
      setStale(false);
    } catch (error) {
      if (turn !== asked.current) return;
      const next = failureOf(error);
      // What is on the screen stays when a refresh is lost.
      if (next === "network" || next === "failed" || next === "tooMany") setStale(true);
      setFailure(next);
    }
  }, [api]);

  const loadZones = useCallback(() => void api.zones().then(setZones), [api]);

  useEffect(() => {
    void load();
    loadZones();
    const again = () => {
      if (document.visibilityState === "visible") void load();
    };
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    return () => {
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, [load, loadZones]);

  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);

  const lost = () => setFailure(unavailable());

  const apply = (shop: ShopifyShop, message: string) => {
    // An older read must not bring back the shop as it was.
    asked.current += 1;
    setData((current) => ({ orders: [], cursor: null, ...current, shop }));
    setNotice(message);
  };

  async function disconnect() {
    try {
      shown.current = 0;
      apply(await api.disconnect(), t("disconnect.done"));
    } catch (error) {
      setNotice(null);
      setFailure(failureOf(error));
      setStale(true);
    }
  }

  async function more(cursor: string) {
    try {
      const page = await api.listOrders({ cursor });
      setData((current) => {
        if (!current) return current;
        const orders = [...current.orders, ...page.items];
        shown.current = orders.length;
        return { ...current, orders, cursor: page.next_cursor };
      });
    } catch (error) {
      setStale(true);
      setFailure(failureOf(error));
    }
  }

  const replace = (order: ShopifyOrder) =>
    setData(
      (current) =>
        current && {
          ...current,
          orders: current.orders.map((other) => (other.id === order.id ? order : other)),
        },
    );

  // These end the page: nothing on it could work.
  const fatal =
    failure === "outside" || failure === "blocked" || failure === "session" || failure === "off";
  const connection = data?.shop.connection ?? null;
  const orders = data
    ? [
        ...data.orders.filter(needsSomebody),
        ...data.orders.filter((order) => !needsSomebody(order)),
      ]
    : [];

  return (
    <main id="main" className="mx-auto flex w-full max-w-2xl min-w-0 flex-col gap-4 p-4">
      <header className="flex flex-col items-start gap-2">
        <Logo />
        <h1 className="text-h3">{t("title")}</h1>
        {data ? (
          <p className="text-sm text-muted">
            <Ltr className="break-all">{data.shop.shop}</Ltr>
          </p>
        ) : null}
      </header>

      {notice ? (
        <div ref={noticeRef} tabIndex={-1} className="rounded-lg">
          <Alert tone="success">{notice}</Alert>
        </div>
      ) : null}

      {fatal ? (
        <Alert tone={failure === "outside" ? "info" : "error"}>
          {failure === "outside" || failure === "blocked" ? (
            <>
              <strong className="block">{t(`${failure}.title`)}</strong>
              {t(`${failure}.text`)}
            </>
          ) : (
            t(`error.${failure}`)
          )}
        </Alert>
      ) : failure ? (
        <Alert tone="error">
          <span className="flex flex-col items-start gap-2">
            {stale && data ? t("refreshFailed") : t(`error.${failure}`)}
            <Button size="sm" variant="secondary" onClick={() => void load()}>
              {t("retry")}
            </Button>
          </span>
        </Alert>
      ) : !data ? (
        <p aria-busy="true" className="text-muted">
          {t("loading")}
        </p>
      ) : null}

      {!fatal && data && !connection ? (
        <ConnectForm
          onUnavailable={lost}
          connect={async (key) => {
            const shop = await api.connect(key);
            apply(shop, t("connect.done"));
            void load();
          }}
        />
      ) : null}

      {!fatal && data && connection ? (
        <>
          <Card as="section" aria-labelledby="connection-title" className="flex flex-col gap-2 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="connection-title" className="text-h4 break-words">
                <bdi>{connection.company_name}</bdi>
              </h2>
              <Badge tone={connection.mode === "test" ? "warning" : "success"}>
                {t(`connection.${connection.mode}`)}
              </Badge>
            </div>
            {connection.mode === "test" ? (
              <Alert tone="warning">{t("connection.testText")}</Alert>
            ) : (
              <p className="text-sm">{t("connection.liveText")}</p>
            )}
            <p className="text-xs text-muted">
              {t.rich("connection.key", {
                key: () => <Ltr>{`••••${connection.key_last4}`}</Ltr>,
              })}
            </p>
          </Card>

          {data.shop.settings ? (
            <section aria-labelledby="orders-title" className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 id="orders-title" className="text-h4">
                  {t("orders.title")}
                </h2>
                <Button size="sm" variant="ghost" onClick={() => void load()}>
                  {t("refresh")}
                </Button>
              </div>
              {orders.length === 0 ? (
                <p className="text-sm text-muted">{t("orders.empty")}</p>
              ) : (
                <ul className="flex flex-col gap-3">
                  {orders.map((order) => (
                    <li key={order.id}>
                      <OrderCard
                        order={order}
                        api={api}
                        live={connection.mode === "live"}
                        zones={zones}
                        onChange={replace}
                        onReload={() => void load()}
                        onUnavailable={lost}
                      />
                    </li>
                  ))}
                </ul>
              )}
              {data.cursor ? (
                <Button variant="secondary" onClick={() => void more(data.cursor!)}>
                  {t("orders.more")}
                </Button>
              ) : null}
            </section>
          ) : null}

          <SettingsForm
            key={data.shop.shop}
            saved={data.shop.settings}
            zones={zones}
            onReloadZones={loadZones}
            onUnavailable={lost}
            save={async (settings) => {
              const shop = await api.saveSettings(settings);
              asked.current += 1;
              setData((current) => current && { ...current, shop });
              setNotice(null);
              void load();
            }}
          />

          <Button variant="danger" className="self-start" onClick={() => setLeaving(true)}>
            {t("disconnect.button")}
          </Button>
          <Dialog
            open={leaving}
            onClose={() => setLeaving(false)}
            title={t("disconnect.title")}
            actions={
              <>
                <Button type="submit" variant="ghost" autoFocus>
                  {t("disconnect.back")}
                </Button>
                <Button type="submit" variant="danger" onClick={() => void disconnect()}>
                  {t("disconnect.confirm")}
                </Button>
              </>
            }
          >
            <p>{t("disconnect.text")}</p>
          </Dialog>
        </>
      ) : null}
    </main>
  );
}
