import { Name } from "../format";
import { useTranslations } from "next-intl";
import { Button, Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { hasAccess, isBackofficeRole } from "@fastgo/domain";
import { Link } from "@/i18n/navigation";
import { duration, type Dashboard } from "@/lib/dashboard";
import { pathOf } from "@/lib/nav";
import { filtersToSearch } from "@/lib/dispatch-filters";
import { canConfirm } from "@/lib/order-actions";
import { useRole } from "../merchants/shared";
import { OrderStatusBadge } from "../orders/order-status";
import { n, useMayOpen } from "./parts";

type AtRiskOrder = Dashboard["at_risk"][number];

/**
 * A01: the orders late or with no driver, each with its next step in the row, only for a role that may do it: confirm a new order (DR05,
 * on its page), assign a driver to a confirmed one that has none (DR08, what the API's assign accepts; the queue is filtered as BO4's
 * offer does), else open the order. One action of the page is filled: the first row, in the API's order (the most urgent), that waits
 * for a person.
 */
export function AtRisk({ orders }: { orders: AtRiskOrder[] }) {
  const t = useTranslations("backoffice.dashboard.atRisk");
  const offers = useTranslations("offers");
  const role = useRole();
  const mayOpenOrder = useMayOpen()("commandes");
  const mayAssign = isBackofficeRole(role) && hasAccess(role, ["DR08"]);
  const assigns = (o: AtRiskOrder) => mayAssign && o.status === "confirmed" && !o.driver_name;
  const confirms = (o: AtRiskOrder) =>
    mayOpenOrder && isBackofficeRole(role) && canConfirm(role, o.status);
  const next = orders.find((o) => assigns(o) || confirms(o))?.order_id;
  const acts = orders.some((o) => mayOpenOrder || assigns(o));
  const action = (o: AtRiskOrder) => {
    const variant = o.order_id === next ? "primary" : "secondary";
    const page = `/commandes/${o.order_id}`;
    if (assigns(o)) {
      const search = filtersToSearch({
        zone: null,
        service: o.service,
        cursors: [],
        order: o.order_id,
      });
      return (
        <Button as={Link} size="sm" variant={variant} href={`${pathOf("dispatch")}?${search}`}>
          {t("assign")}
        </Button>
      );
    }
    if (!mayOpenOrder) return null;
    const confirm = confirms(o);
    return (
      <Button
        as={Link}
        size="sm"
        variant={confirm ? variant : "secondary"}
        href={page}
        aria-label={t(confirm ? "confirmOrder" : "openOrder", { code: o.tracking_number })}
      >
        {t(confirm ? "confirm" : "open")}
      </Button>
    );
  };
  return (
    <Card as="section" aria-labelledby="risk-title" flush className="flex flex-col">
      <h2 id="risk-title" className="text-h4 px-5 pt-5 pb-3">
        {t("title")}
      </h2>
      {orders.length === 0 ? (
        <p className="p-5 pt-0 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("code")}</Th>
              <Th>{t("offer")}</Th>
              <Th>{t("status")}</Th>
              <Th>{t("delay")}</Th>
              <Th>{t("driver")}</Th>
              {acts ? <Th>{t("action")}</Th> : null}
            </Tr>
          </THead>
          <TBody>
            {orders.map((o) => (
              <Tr key={o.order_id}>
                <Td label={t("code")}>
                  {mayOpenOrder ? (
                    <Link
                      href={`/commandes/${o.order_id}`}
                      className="font-medium text-orange-dark underline"
                    >
                      <Ltr mono>{o.tracking_number}</Ltr>
                    </Link>
                  ) : (
                    <Ltr mono>{o.tracking_number}</Ltr>
                  )}
                </Td>
                <Td label={t("offer")}>{offers(`${o.service}.name`)}</Td>
                <Td label={t("status")}>
                  <OrderStatusBadge status={o.status} />
                </Td>
                <Td label={t("delay")}>
                  <span
                    className={
                      o.minutes_left !== null && o.minutes_left < 0
                        ? "font-semibold text-danger"
                        : undefined
                    }
                  >
                    {o.minutes_left === null
                      ? t("noPromise")
                      : t.rich(o.minutes_left < 0 ? "late" : "left", {
                          ...duration(Math.abs(o.minutes_left)),
                          n,
                        })}
                  </span>
                </Td>
                <Td label={t("driver")}>
                  <Name>{o.driver_name ?? t("noDriver")}</Name>
                </Td>
                {acts ? <Td label={t("action")}>{action(o)}</Td> : null}
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
    </Card>
  );
}
