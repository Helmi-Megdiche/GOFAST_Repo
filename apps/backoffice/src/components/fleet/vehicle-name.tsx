import { useTranslations } from "next-intl";
import { Ltr } from "@fastgo/ui";
import { Name } from "../format";

/** A vehicle as named on the page of its driver: "Moto Sym · 123 TU 4567" (GES-03). */
export function VehicleName({
  vehicle,
}: {
  vehicle: { name: string | null; plate: string | null };
}) {
  const t = useTranslations("backoffice.drivers.detail");
  return (
    <>
      <Name>{vehicle.name ?? t("vehicleUnnamed")}</Name>
      {" · "}
      {vehicle.plate ? <Ltr mono>{vehicle.plate}</Ltr> : t("plateMissing")}
    </>
  );
}
