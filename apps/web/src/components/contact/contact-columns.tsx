"use client";

import dynamic from "next/dynamic";
import { useEffect, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Icon, type IconName } from "@fastgo/ui";
import { canDrawMap } from "@fastgo/ui/address";
import { headOfficePort } from "@/lib/data";
import type { HeadOffice } from "@/lib/data/ports";

// MapLibre needs the browser. Without its code there is no map.
const OfficeMap = dynamic(() => import("./office-map").catch(() => ({ default: () => null })), {
  ssr: false,
});

export type ContactDetail = { icon: IconName; text: string };

/**
 * W07: the details, the form, and (FE-12) the way to the head office under the details. The address is read in the browser: until it is
 * there, and when none is set or it cannot be read, the page shows its placeholder and nothing else. On a phone the way comes after the
 * form and holds the whole address; the line above the form keeps to one line, so an address that arrives late never moves the form.
 */
export function ContactColumns({
  intro,
  details,
  form,
}: {
  intro: ReactNode;
  details: ContactDetail[];
  form: ReactNode;
}) {
  const locale = useLocale() as Locale;
  const [office, setOffice] = useState<HeadOffice | null>(null);
  useEffect(() => {
    let active = true;
    void headOfficePort()
      .read()
      .then((found) => {
        if (active) setOffice(found);
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="grid grid-cols-1 gap-8 md:grid-cols-[minmax(0,1fr)_minmax(0,460px)] md:grid-rows-[auto_1fr] md:items-start md:gap-x-12">
      <div className="flex min-w-0 flex-col gap-4">
        {intro}
        <ul className="mt-2 flex flex-col gap-4">
          {details.map((detail) => (
            <li key={detail.icon} className="flex items-center gap-2.5">
              <Icon name={detail.icon} className="shrink-0 text-orange-dark" />
              {detail.icon === "pin" && office ? (
                <address className="min-w-0 truncate not-italic md:whitespace-normal md:[overflow-wrap:anywhere]">
                  {office.address[locale]}
                </address>
              ) : (
                detail.text
              )}
            </li>
          ))}
        </ul>
      </div>
      <div className="min-w-0 md:col-start-2 md:row-span-2 md:row-start-1">{form}</div>
      {office ? <Way address={office.address[locale]} point={office.point} /> : null}
    </div>
  );
}

/** "Plan d'accès": the map where one can be drawn, and the itinerary. */
function Way({ address, point }: { address: string; point: HeadOffice["point"] }) {
  const t = useTranslations("contact.office");
  // Asked first, so a device with no map never sees an empty frame.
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

  return (
    <section
      aria-labelledby="office-title"
      className="flex min-w-0 flex-col items-start gap-3 md:col-start-1 md:row-start-2"
    >
      <h2 id="office-title" className="text-h4">
        {t("title")}
      </h2>
      <p className="w-full [overflow-wrap:anywhere] md:hidden">{address}</p>
      {hasMap ? (
        <div className="w-full">
          <OfficeMap point={point} onUnavailable={() => setHasMap(false)} />
        </div>
      ) : null}
      <a
        href={`https://www.google.com/maps/dir/?api=1&destination=${point.lat},${point.lng}`}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex min-h-11 items-center gap-2 font-semibold text-orange-dark underline underline-offset-2"
      >
        <Icon name="pin" />
        {t("directions")}
        <span className="sr-only">{t("newTab")}</span>
      </a>
    </section>
  );
}
