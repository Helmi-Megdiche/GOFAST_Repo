import type { IconName } from "@fastgo/ui";

export type NavKey =
  | "home"
  | "orders"
  | "returns"
  | "labels"
  | "invoices"
  | "claims"
  | "addresses"
  | "profile"
  | "import"
  | "cod"
  | "statements"
  | "company"
  | "points"
  | "team"
  | "email"
  | "api";

export type NavEntry = {
  key: NavKey;
  icon: IconName;
  href: string;
  /** Only ready entries render: no dead link. Each later PR flips the flag of its own route. */
  ready: boolean;
  /** Merchant team roles allowed to see the entry (H5). Absent means every role. */
  roles?: ("admin" | "user")[];
  /** The `account` capability this entry needs; hidden when the api has no route for it (20-d). */
  feature?: "invoices" | "claims" | "addressBook";
};

/** Every route of the client and merchant spaces (umbrella parts A to F); PR 0 builds the two homes. */
export const SPACE_NAV: Record<"customer" | "merchant", NavEntry[]> = {
  customer: [
    { key: "home", icon: "home", href: "/compte", ready: true },
    { key: "orders", icon: "list", href: "/compte/commandes", ready: true },
    { key: "invoices", icon: "rcpt", href: "/compte/factures", ready: true, feature: "invoices" },
    { key: "claims", icon: "msg", href: "/compte/reclamations", ready: true, feature: "claims" },
    {
      key: "addresses",
      icon: "pin",
      href: "/compte/adresses",
      ready: true,
      feature: "addressBook",
    },
    { key: "profile", icon: "user", href: "/compte/profil", ready: true },
  ],
  merchant: [
    { key: "home", icon: "home", href: "/pro", ready: true },
    { key: "orders", icon: "list", href: "/pro/commandes", ready: true },
    { key: "returns", icon: "ref", href: "/pro/retours", ready: true },
    { key: "import", icon: "ul", href: "/pro/import", ready: true },
    { key: "labels", icon: "print", href: "/pro/etiquettes", ready: true },
    { key: "cod", icon: "cash", href: "/pro/cod", ready: true, roles: ["admin"] },
    {
      key: "invoices",
      icon: "rcpt",
      href: "/pro/factures",
      ready: true,
      roles: ["admin"],
      feature: "invoices",
    },
    { key: "statements", icon: "doc", href: "/pro/releves", ready: true, roles: ["admin"] },
    { key: "points", icon: "pin", href: "/pro/points", ready: true },
    { key: "team", icon: "users", href: "/pro/equipe", ready: true, roles: ["admin"] },
    { key: "api", icon: "bolt", href: "/pro/api", ready: true },
    { key: "claims", icon: "msg", href: "/pro/reclamations", ready: true, feature: "claims" },
    { key: "company", icon: "bldg", href: "/pro/entreprise", ready: true, roles: ["admin"] },
    { key: "email", icon: "user", href: "/pro/email", ready: true },
  ],
};

type SpaceTab = {
  key: "home" | "orders" | "invoices" | "account" | "new" | "menu";
  href: string;
  icon: IconName;
};

/** L3, the phone's bar. The merchant's four are the same for every role; the pages of the role are behind "Menu". */
export const SPACE_TABS: Record<"customer" | "merchant", SpaceTab[]> = {
  customer: [
    { key: "home", href: "/compte", icon: "home" },
    { key: "orders", href: "/compte/commandes", icon: "list" },
    { key: "invoices", href: "/compte/factures", icon: "rcpt" },
    { key: "account", href: "/compte/profil", icon: "user" },
  ],
  merchant: [
    { key: "home", href: "/pro", icon: "home" },
    { key: "orders", href: "/pro/commandes", icon: "list" },
    { key: "new", href: "/commander", icon: "plus" },
    { key: "menu", href: "/pro/menu", icon: "menu" },
  ],
};

/** L3: the entries the bar has no room for, in their groups: under "Compte", and the merchant's "Menu", the money first. */
export const SPACE_ROWS: Record<"customer" | "merchant", NavKey[][]> = {
  customer: [["addresses", "claims"]],
  merchant: [
    ["cod", "invoices", "statements"],
    ["returns", "import", "labels", "points"],
    ["claims", "team", "api", "company", "email"],
  ],
};

/**
 * The entries a person sees: ready ones, for a role-restricted entry only an allowed role, and
 * (customer space) only those whose `account` capability is on. `available` is omitted when
 * everything is on.
 */
export function visibleNav(
  kind: "customer" | "merchant",
  role: "admin" | "user" | null,
  available: (feature: NonNullable<NavEntry["feature"]>) => boolean = () => true,
) {
  return SPACE_NAV[kind].filter(
    (entry) =>
      entry.ready &&
      (!entry.roles || (role !== null && entry.roles.includes(role))) &&
      (!entry.feature || available(entry.feature)),
  );
}

/** The entry the page belongs to. A merchant's order, invoice, claim and API pages stay under their entry. */
export function isCurrent(kind: "customer" | "merchant", href: string, pathname: string): boolean {
  if (pathname === href) return true;
  const nested = ["/pro/commandes", "/pro/factures", "/pro/reclamations", "/pro/api"].includes(
    href,
  );
  return kind === "merchant" && nested && pathname.startsWith(`${href}/`);
}
