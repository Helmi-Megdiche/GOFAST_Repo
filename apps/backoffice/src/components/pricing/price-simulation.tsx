"use client";

import { useEffect, useRef, useState, type Ref } from "react";
import { useTranslations } from "next-intl";
import { Alert, Badge, Button, Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  simulateGrid,
  type PriceSimulation as Simulation,
  type PriceSimulationRequest,
} from "@/lib/price-simulation";
import type { PriceListRefusal } from "@/lib/price-grids";
import { DateOnly, DateTime, Money, SignedMoney, ltrNumber } from "../format";
import { useSession } from "../session";

type Asked = { seq: number; key: string } & (
  | { phase: "running" }
  | { phase: "done"; result: Simulation }
  | { phase: "failed"; refusal: PriceListRefusal | "unavailable" }
);
type Heading = "h2" | "h3";

/**
 * BO-14: tries a grid on past orders, nothing is saved. `content` is null while the form cannot be sent. A result is shown only for the
 * exact content that was simulated (RV-05).
 */
export function PriceSimulation({
  content,
  headingAs: Title = "h2",
  disabled,
  onAsk,
}: {
  content: PriceSimulationRequest | null;
  headingAs?: Heading;
  disabled?: boolean;
  /** Called on each request, so the form can show what is wrong with it. */
  onAsk?: () => void;
}) {
  const t = useTranslations("backoffice.pricing.simulation");
  const errors = useTranslations("backoffice.pricing.errors");
  const retry = useTranslations("backoffice.pricing")("retry");
  const { client, reload } = useSession();
  const key = content ? JSON.stringify(content) : null;
  const [asked, setAsked] = useState<Asked | null>(null);
  const [arrived, setArrived] = useState(0);
  const seq = useRef(0);
  const latest = useRef(key);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    latest.current = key;
  }, [key]);
  useEffect(() => {
    if (arrived > 0) heading.current?.focus();
  }, [arrived]);

  const current = asked && asked.key === key ? asked : null;
  const busy = current?.phase === "running";

  function ask() {
    onAsk?.();
    if (!content || !key) return;
    const mine = ++seq.current;
    setAsked({ seq: mine, key, phase: "running" });
    void simulateGrid(client, content).then((answer) => {
      // A later request replaces this one.
      if (mine !== seq.current) return;
      if (answer.status === "unauthorized") return reload();
      if (answer.status === "ok") {
        setAsked({ seq: mine, key, phase: "done", result: answer.item });
        if (latest.current === key) setArrived(mine);
      } else
        setAsked({
          seq: mine,
          key,
          phase: "failed",
          refusal: answer.status === "refused" ? answer.refusal : "unavailable",
        });
    });
  }

  return (
    <Card
      as="section"
      aria-labelledby="simulation-title"
      data-simulation
      className="flex min-w-0 flex-col gap-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <Title id="simulation-title" className="text-h4">
            {t("title")}
          </Title>
          <p className="text-sm text-muted">{t("hint")}</p>
        </div>
        <Button variant="secondary" disabled={disabled || busy} aria-busy={busy} onClick={ask}>
          {t("run")}
        </Button>
      </div>
      {asked && !current ? <Alert tone="info">{t("stale")}</Alert> : null}
      {current?.phase === "running" ? (
        <p role="status" className="text-sm text-muted">
          {t("running")}
        </p>
      ) : current?.phase === "failed" ? (
        <Alert tone="error">
          <span className="flex flex-col items-start gap-2">
            {errors(current.refusal)}
            <Button size="sm" variant="secondary" onClick={ask}>
              {retry}
            </Button>
          </span>
        </Alert>
      ) : current?.phase === "done" ? (
        <Result
          result={current.result}
          general={!content?.contract_id}
          headingRef={heading}
          level={Title === "h2" ? "h3" : "h4"}
        />
      ) : null}
    </Card>
  );
}

function Result({
  result,
  general,
  headingRef,
  level: Sub,
}: {
  result: Simulation;
  /** The general grid: the customers with a grid of their own are not in the figures (R206). */
  general: boolean;
  headingRef: Ref<HTMLHeadingElement>;
  level: "h3" | "h4";
}) {
  const t = useTranslations("backoffice.pricing.simulation");
  const empty = result.orders === 0 && result.not_offered.orders === 0;
  const period = (
    <p className="text-sm text-muted">
      {t.rich("period", {
        from: () => <DateOnly value={result.from} />,
        to: () => <DateOnly value={result.to} />,
      })}
    </p>
  );
  return (
    <div data-result className="flex min-w-0 flex-col gap-4 border-t border-line pt-4">
      <Card tone="flat" className="flex flex-col gap-3">
        <Sub ref={headingRef} tabIndex={-1} className="flex flex-col gap-1">
          <span className="text-sm font-medium text-muted">{t("effect")}</span>
          {empty ? (
            <span className="text-md font-semibold text-ink">
              {t(result.left_out > 0 ? "emptyLeftOut" : "empty")}
            </span>
          ) : (
            <span data-difference className="text-d2 text-ink">
              <SignedMoney millimes={result.difference_millimes} />
            </span>
          )}
        </Sub>
        {period}
        {empty ? null : (
          <dl className="flex flex-wrap gap-x-10 gap-y-2 border-t border-line pt-3">
            {(
              [
                ["current", result.current_millimes],
                ["simulated", result.simulated_millimes],
              ] as const
            ).map(([name, millimes]) => (
              <div key={name}>
                <dt className="text-2xs text-muted">{t(name)}</dt>
                <dd className="m-0 text-lg font-semibold text-ink">
                  <Money millimes={millimes} />
                </dd>
              </div>
            ))}
          </dl>
        )}
      </Card>
      {empty ? null : (
        <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
          {(
            [
              ["compared", result.orders, "info"],
              ["raised", result.raised, "orange"],
              ["lowered", result.lowered, "success"],
              ["unchanged", result.unchanged, "neutral"],
            ] as const
          ).map(([name, count, tone]) => (
            <li key={name} data-count={name}>
              <Badge tone={tone}>
                <span>{t.rich(`counts.${name}`, { count, n: ltrNumber })}</span>
              </Badge>
            </li>
          ))}
        </ul>
      )}
      {result.not_offered.orders > 0 ? (
        <Alert tone="warning">
          {t.rich("notOfferedWarning", {
            count: result.not_offered.orders,
            n: ltrNumber,
            amount: () => <Money millimes={result.not_offered.current_millimes} />,
          })}
        </Alert>
      ) : null}
      {result.left_out > 0 ? (
        <p className="text-sm text-muted">
          {t.rich("leftOut", { count: result.left_out, n: ltrNumber })}
        </p>
      ) : null}
      {result.services.length > 0 ? <Services result={result} level={Sub} /> : null}
      {empty ? null : <Orders items={result.items} level={Sub} />}
      <p className="text-2xs text-muted">
        {t("note")} {general ? t("generalScope") : null}
      </p>
    </div>
  );
}

function Services({ result, level: Sub }: { result: Simulation; level: "h3" | "h4" }) {
  const t = useTranslations("backoffice.pricing.simulation");
  const offers = useTranslations("offers");
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Sub className="text-sm font-semibold text-ink">{t("services")}</Sub>
      <Table label={t("services")} caption={t("services")} stacked>
        <THead>
          <Tr>
            <Th>{t("columns.offer")}</Th>
            <Th alignEnd>{t("columns.current")}</Th>
            <Th alignEnd>{t("columns.simulated")}</Th>
            <Th alignEnd>{t("columns.difference")}</Th>
          </Tr>
        </THead>
        <TBody>
          {result.services.map((row) => (
            <Tr key={row.service} data-service={row.service}>
              <Td label={t("columns.offer")}>
                <span className="font-semibold">{offers(`${row.service}.name`)}</span>
              </Td>
              <Td label={t("columns.current")} alignEnd>
                <Money millimes={row.current_millimes} />
              </Td>
              <Td label={t("columns.simulated")} alignEnd>
                <Money millimes={row.simulated_millimes} />
              </Td>
              <Td label={t("columns.difference")} alignEnd>
                <span className="font-semibold">
                  <SignedMoney millimes={row.difference_millimes} />
                </span>
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </div>
  );
}

/** The orders the change moves most. Null for management, which reads the figures and not the orders (DR02, DR03). */
function Orders({ items, level: Sub }: { items: Simulation["items"]; level: "h3" | "h4" }) {
  const t = useTranslations("backoffice.pricing.simulation");
  const offers = useTranslations("offers");
  if (items === null) return <p className="text-sm text-muted">{t("ordersHidden")}</p>;
  if (items.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Sub className="text-sm font-semibold text-ink">{t("orders")}</Sub>
      <Table label={t("orders")} caption={t("orders")} stacked>
        <THead>
          <Tr>
            <Th>{t("columns.order")}</Th>
            <Th>{t("columns.date")}</Th>
            <Th>{t("columns.offer")}</Th>
            <Th alignEnd>{t("columns.current")}</Th>
            <Th alignEnd>{t("columns.simulated")}</Th>
            <Th alignEnd>{t("columns.difference")}</Th>
          </Tr>
        </THead>
        <TBody>
          {items.map((order) => (
            <Tr key={order.id} data-order={order.id}>
              <Td label={t("columns.order")}>
                {/* A new tab: the form and the result stay here. */}
                <Link
                  href={`/commandes/${order.id}`}
                  target="_blank"
                  className="font-medium whitespace-nowrap text-orange-dark underline"
                >
                  <Ltr mono>{order.tracking_number}</Ltr>
                  <span className="sr-only"> {t("newTab")}</span>
                </Link>
              </Td>
              <Td label={t("columns.date")}>
                <DateTime value={order.created_at} style="date" />
              </Td>
              <Td label={t("columns.offer")}>{offers(`${order.service}.name`)}</Td>
              <Td label={t("columns.current")} alignEnd>
                <Money millimes={order.current_millimes} />
              </Td>
              <Td label={t("columns.simulated")} alignEnd>
                {order.simulated_millimes === null ? (
                  <Badge tone="warning">{t("notOffered")}</Badge>
                ) : (
                  <Money millimes={order.simulated_millimes} />
                )}
              </Td>
              <Td label={t("columns.difference")} alignEnd>
                {order.difference_millimes === null ? (
                  <span>—</span>
                ) : (
                  <span className="font-semibold">
                    <SignedMoney millimes={order.difference_millimes} />
                  </span>
                )}
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </div>
  );
}
