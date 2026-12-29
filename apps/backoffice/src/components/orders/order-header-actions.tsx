"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button, Icon } from "@fastgo/ui";
import { formatPhone } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Link } from "@/i18n/navigation";
import { canEdit } from "@/lib/edit-order";
import { canCancel } from "@/lib/order-actions";
import { dispatchHref, parcelsToCheck, primaryAction } from "@/lib/order-primary";
import type { OrderDetail } from "@/lib/orders";
import { canPrintLabels, isLabelPrintable, labelsHref } from "@/lib/parcels";
import { AssignByParcels } from "./order-assign";
import { useRole } from "./order-actions";
import { LabelsStep } from "./order-labels-step";

export type OrderDialog = "confirm" | "cancel" | "reschedule";

/**
 * BO10 (A03): the buttons of the order page. The one filled button follows the state of the order (`primaryAction`), the others are
 * outlined, and Cancel is the red one. Each is offered only to a role the API lets do it.
 */
export function OrderHeaderActions({
  order,
  onOpen,
}: {
  order: OrderDetail;
  onOpen: (dialog: OrderDialog) => void;
}) {
  const t = useTranslations("backoffice.orders.detail");
  const actions = useTranslations("backoffice.orders.actions");
  const edit = useTranslations("backoffice.orders.edit");
  const incidents = useTranslations("backoffice.incidents.pickups");
  const role = useRole();
  const locale = useLocale() as Locale;
  const [printing, setPrinting] = useState(false);
  if (!role) return null;
  const primary = primaryAction(order, role);
  const toCheck = parcelsToCheck(order, role);
  const phone = order.sender.phone;
  return (
    <>
      {canEdit(role, order.status) ? (
        <Button as={Link} href={`/commandes/${order.id}/modifier`} size="sm" variant="secondary">
          {edit("open")}
        </Button>
      ) : null}
      {canPrintLabels(role) && order.parcels.some(isLabelPrintable) ? (
        <>
          <Button
            size="sm"
            variant="secondary"
            aria-haspopup="dialog"
            aria-label={t("printLabelsOf", { number: order.tracking_number })}
            onClick={() => setPrinting(true)}
          >
            <Icon name="print" size="sm" />
            {t("labels")}
          </Button>
          <LabelsStep open={printing} onClose={() => setPrinting(false)}>
            {(format) => (
              <Button
                as="a"
                size="sm"
                href={labelsHref(order.id, locale, format)}
                download
                aria-label={t("printLabelsOf", { number: order.tracking_number })}
                onClick={() => setPrinting(false)}
              >
                {t("printLabels")}
              </Button>
            )}
          </LabelsStep>
        </>
      ) : null}
      {/* The slip: the same roles as the read of the order (`getOrderSlip`), so whoever sees the page may take it. */}
      <Button
        as="a"
        size="sm"
        variant="secondary"
        href={`/v1/orders/${order.id}/slip?lang=${locale}`}
        download
        aria-label={t("slipOf", { number: order.tracking_number })}
      >
        <Icon name="file" size="sm" />
        {t("slip")}
      </Button>
      {phone ? (
        <Button
          as="a"
          size="sm"
          variant="secondary"
          href={`tel:${phone}`}
          aria-label={t("callCustomerOf", {
            name: order.sender.name ?? "",
            phone: formatPhone(phone) || phone,
          })}
        >
          <Icon name="phone" size="sm" />
          {t("callCustomer")}
        </Button>
      ) : null}
      {canCancel(role, order.status, order.cancel_option.option) ? (
        <Button size="sm" variant="danger" onClick={() => onOpen("cancel")}>
          {actions("cancel")}
        </Button>
      ) : null}
      {primary?.kind === "confirm" ? (
        <Button size="sm" onClick={() => onOpen("confirm")}>
          {actions("confirm")}
        </Button>
      ) : primary?.kind === "reschedule" ? (
        <Button size="sm" onClick={() => onOpen("reschedule")}>
          {incidents("rescheduleShort")}
        </Button>
      ) : primary ? (
        <Button
          as={Link}
          size="sm"
          href={
            primary.kind === "assign"
              ? dispatchHref(order, primary.leg)
              : `/colis/${primary.parcelId}`
          }
        >
          {actions(primary.kind)}
        </Button>
      ) : toCheck.length ? (
        <AssignByParcels key={toCheck.join()} order={order} role={role} ids={toCheck} />
      ) : null}
    </>
  );
}
