import { useTranslations } from "next-intl";
import { Chip, ChipNav } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { CITY_PAGES } from "@/lib/seo-routes";

/** Links to the city pages (FE-08). `exclude` hides the current city. */
export function CityLinks({ label, exclude }: { label: string; exclude?: string }) {
  const g = useTranslations("order.address.governorates");
  return (
    <ChipNav label={label} className="flex-row flex-wrap gap-2">
      {CITY_PAGES.filter((city) => city.slug !== exclude).map((city) => (
        <Chip key={city.slug} as={Link} href={`/zones/${city.slug}`}>
          {g(city.key)}
        </Chip>
      ))}
    </ChipNav>
  );
}
