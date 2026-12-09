"use client";

import { useTranslations } from "next-intl";
import { Button, cn } from "@fastgo/ui";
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
  return (
    <Button
      as={Link}
      href={entry.href}
      variant="inverse"
      size={size}
      // A min width wide enough for both words: "Connexion" becoming "Mon compte" does not move the row.
      className={cn("min-w-32 justify-center", className)}
      onClick={onClick}
    >
      {t(entry.label)}
    </Button>
  );
}
