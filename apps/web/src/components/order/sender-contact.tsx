"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Button, Icon, Ltr } from "@fastgo/ui";
import { formatPhone } from "@fastgo/domain";
import { useLoader } from "@/components/account/use-loader";
import { profilePort } from "@/lib/data";
import { useSession } from "@/lib/data/use-session";

type Props = {
  /** The form's values now. */
  name: string;
  phone: string;
  /** One of the two fields is in error: they are shown. */
  invalid: boolean;
  /** Both came from the account and nobody changed them: they follow it. */
  prefilled: boolean;
  /** False when the saved draft is not what this tab shows: another tab wrote it, nothing fills itself. */
  mayPrefill: () => boolean;
  onFill: (name: string, phone: string) => void;
  /** The two fields; `focus` puts the cursor in the first one. */
  children: (focus: boolean) => ReactNode;
};

/**
 * Who sends, on W11 (O3). A signed-in customer reads their name and phone on one line, taken from the account until they
 * change them: a button opens the fields, as the sender can be somebody else. Anybody else has the fields.
 */
export function SenderContact(props: Props) {
  const session = useSession();
  if (session?.kind !== "customer") return props.children(false);
  // Keyed: another account starts from nothing.
  return <OwnContact key={session.accountId} {...props} />;
}

function OwnContact({ name, phone, invalid, prefilled, mayPrefill, onFill, children }: Props) {
  const t = useTranslations("order.sender");
  const { state } = useLoader((session) => profilePort().get(session), "order-sender");
  // Once open, the fields stay: a line in their place would take away what is being typed.
  const [fields, setFields] = useState<"line" | "open" | "focus">(
    (name || phone) && !(name && phone) ? "open" : "line",
  );
  if (invalid && fields === "line") setFields("open");
  const asked = useRef(false);

  useEffect(() => {
    if (asked.current || state.status === "loading") return;
    asked.current = true;
    const known = state.status === "ready" ? state.data : null;
    const own = known?.phone ? formatPhone(known.phone) : "";
    if ((prefilled || (!name && !phone)) && known?.name && own && mayPrefill()) {
      if (known.name !== name || own !== phone) onFill(known.name, own);
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- once, when the account has answered with nothing to show
    else if (!name || !phone) setFields("open");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.status]);

  if (fields !== "line") return children(fields === "focus");
  // The room of the line while the account is read.
  if (!name || !phone) return <div className="h-15 animate-pulse rounded-lg bg-fill" />;
  return (
    <div className="flex min-h-15 items-center gap-3 rounded-lg border border-line ps-3 pe-1.5">
      <Icon name="user" className="flex-none text-muted" />
      <p className="flex min-w-0 flex-1 flex-col py-2 text-sm">
        <bdi className="self-start font-semibold wrap-anywhere">{name}</bdi>
        <Ltr className="self-start text-muted">{phone}</Ltr>
      </p>
      <Button
        variant="ghost"
        className="size-11 flex-none border-transparent px-0!"
        aria-label={t("editContact")}
        onClick={() => setFields("focus")}
      >
        <Icon name="edit" size="sm" />
      </Button>
    </div>
  );
}
