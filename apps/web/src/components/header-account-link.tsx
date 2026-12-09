"use client";

import { useTranslations } from "next-intl";
import { Button } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { headerEntry } from "@/lib/auth/header-entry";
import { useSession } from "@/lib/data/use-session";

/** "Connexion", or "Mon compte" once a session exists (N8). Same link and a fixed minimum width, so the row never jumps. */
export function HeaderAccountLink({
  className,
  size,
  onClick,
}: {
  className?: string;
  size?: "sm";
  onClick?: () => void;
}) {
  const t = useTranslations("nav");
  const entry = headerEntry(useSession());
  const other = entry.label === "signIn" ? "account" : "signIn";
  return (
    <Button
      as={Link}
      href={entry.href}
      variant="inverse"
      size={size}
      className={className}
      onClick={onClick}
    >
      {/* Both words share one grid cell, the other one invisible: the button is always as wide as
          the longer word, so "Connexion" becoming "Mon compte" does not move the row. */}
      <span className="grid justify-items-center">
        <span className="col-start-1 row-start-1">{t(entry.label)}</span>
        <span aria-hidden="true" className="invisible col-start-1 row-start-1">
          {t(other)}
        </span>
      </span>
    </Button>
  );
}
