import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Button, Dialog } from "@fastgo/ui";
import type { LabelFormat } from "@/lib/label-format";
import { LabelPrint } from "../label-print";

/**
 * BO10: the print step of the order labels. The format is asked here, beside the button that makes the file, and remembered on the
 * device as before.
 */
export function LabelsStep({
  open,
  onClose,
  children,
}: {
  open: boolean;
  onClose: () => void;
  /** The button (or link) that makes the file, in the chosen format. */
  children: (format: LabelFormat) => ReactNode;
}) {
  const t = useTranslations("backoffice.orders.list.labels");
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t("button")}
      actions={
        <Button type="submit" variant="ghost" autoFocus>
          {t("close")}
        </Button>
      }
    >
      {/* Mounted while open only: one format control on the page. */}
      {open ? <LabelPrint>{children}</LabelPrint> : null}
    </Dialog>
  );
}
