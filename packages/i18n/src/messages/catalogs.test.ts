import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import ar from "./ar.json";
import en from "./en.json";
import fr from "./fr.json";
import { flatten, renderArReview, type Catalog } from "../../scripts/ar-review.ts";

const flat = { fr: flatten(fr), en: flatten(en), ar: flatten(ar) };
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("message catalogs", () => {
  it("fr, en and ar have exactly the same keys", () => {
    const keys = Object.keys(flat.fr).sort();
    expect(Object.keys(flat.en).sort()).toEqual(keys);
    expect(Object.keys(flat.ar).sort()).toEqual(keys);
  });

  it("has no empty string", () => {
    for (const [locale, entries] of Object.entries(flat)) {
      for (const [key, value] of Object.entries(entries)) {
        expect(value.trim(), `${locale}:${key}`).not.toBe("");
      }
    }
  });

  it("never shows the old brand name FastGo (the brand is GOFAST)", () => {
    for (const [locale, entries] of Object.entries(flat)) {
      for (const [key, value] of Object.entries(entries)) {
        expect(value.toLowerCase(), `${locale}:${key}`).not.toContain("fastgo");
      }
    }
  });

  it("uses the same {placeholders} in every language", () => {
    for (const [key, value] of Object.entries(flat.fr)) {
      expect(placeholders(flat.en[key] ?? ""), `en:${key}`).toEqual(placeholders(value));
      expect(placeholders(flat.ar[key] ?? ""), `ar:${key}`).toEqual(placeholders(value));
    }
  });
});

describe("apiErrors", () => {
  it("R201_T04: outOfZone, the zone check reason, is an apiErrors key in fr, en and ar", () => {
    for (const [locale, entries] of Object.entries(flat))
      expect(entries["apiErrors.outOfZone"], locale).toBeTruthy();
  });
  it("R204: every RULE_REFUSED reason of a quote has a message in fr, en and ar", () => {
    for (const reason of [
      "outOfZone",
      "addressUnconfirmed",
      "tooManyParcels",
      "tooHeavy",
      "priceUnavailable",
    ])
      for (const [locale, entries] of Object.entries(flat))
        expect(entries[`apiErrors.${reason}`], `${locale} ${reason}`).toBeTruthy();
  });
  it("GH-22 RV-05 R607: every RULE_REFUSED reason of an order has a message in fr, en and ar", () => {
    for (const reason of [
      "quoteChanged",
      "phoneRequired",
      "contractRequired",
      "addressMismatch",
      "freightPayerRequired",
    ])
      for (const [locale, entries] of Object.entries(flat))
        expect(entries[`apiErrors.${reason}`], `${locale} ${reason}`).toBeTruthy();
  });
});

describe("apiErrors of the Google sign-in", () => {
  it("GH-212 R103: every RULE_REFUSED reason of createGoogleSession that has no other text has a message in fr, en and ar", () => {
    for (const reason of [
      "phoneRequired",
      "termsRequired",
      "otherGoogleAccount",
      "linkCodeRequired",
    ])
      for (const [locale, entries] of Object.entries(flat))
        expect(entries[`apiErrors.${reason}`], `${locale} ${reason}`).toBeTruthy();
  });
});

describe("apiErrors of cancel and confirm", () => {
  it("GH-22 R212 R209: every refusal reason of cancelOrder and confirmOrder has a message in fr, en and ar", () => {
    for (const reason of [
      "feeRequired",
      "claimOnly",
      "notCancellable",
      "notWaitingForConfirmation",
    ])
      for (const [locale, entries] of Object.entries(flat))
        expect(entries[`apiErrors.${reason}`], `${locale} ${reason}`).toBeTruthy();
  });
});

describe("apiSms", () => {
  it("GH-22 R903 R904: the tracking SMS exists in fr, en and ar with the same two placeholders", () => {
    for (const [locale, entries] of Object.entries(flat)) {
      const text = entries["apiSms.tracking"] ?? "";
      expect(text, locale).toContain("{tracking_number}");
      expect(text, locale).toContain("{link}");
    }
  });
});

describe("apiSms SUI-04", () => {
  it("SUI-04 the recipient SMS carry the number in all languages, only the failure SMS the link, none an amount or a code", () => {
    for (const [locale, entries] of Object.entries(flat)) {
      for (const key of ["departure", "deliveryFailed", "deliveryFailedFinal", "delivered"]) {
        const text = entries[`apiSms.${key}`] ?? "";
        expect(text, `${locale} ${key}`).toContain("{tracking_number}");
        // the final failure text (R501, no try left) has the link to follow the return, never to pick a window
        expect(text.includes("{link}"), `${locale} ${key}`).toBe(
          key === "deliveryFailed" || key === "deliveryFailedFinal",
        );
        expect(text, `${locale} ${key}`).not.toMatch(/\{(code|amount|minutes)\}/);
      }
    }
  });
});

describe("backoffice (GH-25 25b)", () => {
  const GROUPS = ["pilotage", "exploitation", "relation", "finance", "gestion", "administration"];
  const ITEMS = [
    "tableauDeBord",
    "direction",
    "aConfirmer",
    "dispatch",
    "commandes",
    "colis",
    "incidents",
    "tournees",
    "clients",
    "livreurs",
    "reclamations",
    "caisses",
    "factures",
    "reglements",
    "reversements",
    "comptabilite",
    "contrats",
    "zones",
    "flotte",
    "documents",
    "rapports",
    "utilisateurs",
    "journal",
    "parametres",
  ];
  const ROLES = [
    "management",
    "operations",
    "agent",
    "logistics",
    "customer_service",
    "accountant",
    "cashier",
    "admin",
  ];

  it("every group of the sidebar, each of its 24 items and each of the 8 roles has a label in fr, en and ar", () => {
    for (const [locale, entries] of Object.entries(flat)) {
      for (const g of GROUPS)
        expect(entries[`backoffice.nav.groups.${g}`], `${locale} group ${g}`).toBeTruthy();
      for (const i of ITEMS)
        expect(entries[`backoffice.nav.items.${i}`], `${locale} item ${i}`).toBeTruthy();
      for (const r of ROLES)
        expect(entries[`backoffice.roles.${r}`], `${locale} role ${r}`).toBeTruthy();
    }
  });

  it("the sign-in screen, the refusals and the three guard pages have their texts in fr, en and ar", () => {
    const keys = [
      "signIn.title",
      "signIn.identifier",
      "signIn.password",
      "signIn.code",
      "signIn.submit",
      "signIn.busy",
      "signIn.notice",
      "signIn.errors.invalid",
      "signIn.errors.wait",
      "signIn.errors.unavailable",
      "signIn.errors.retry",
      "signIn.errors.refused",
      "signIn.errors.identifierRequired",
      "signIn.errors.passwordRequired",
      "signIn.errors.codeInvalid",
      "noAccess.title",
      "noAccess.text",
      "noAccess.link",
      "noRole.title",
      "noRole.text",
      "guard.busy",
      "guard.noscript",
      "shell.menu",
      "shell.closeMenu",
      "shell.signOut",
      "shell.language",
      "shell.navLabel",
    ];
    for (const [locale, entries] of Object.entries(flat))
      for (const k of keys) expect(entries[`backoffice.${k}`], `${locale} ${k}`).toBeTruthy();
  });

  it("the wait message takes the seconds, and the placeholders of fr, en and ar are the same", () => {
    for (const [locale, entries] of Object.entries(flat))
      expect(entries["backoffice.signIn.errors.wait"], locale).toContain("{seconds}");
  });
});

describe("business placeholders", () => {
  it("stay visible in square brackets in fr, en and ar", () => {
    const keys = Object.keys(flat.fr).filter((key) => key.startsWith("placeholders."));
    expect(keys.length).toBeGreaterThan(10);
    for (const [locale, entries] of Object.entries(flat)) {
      for (const key of keys) {
        expect(entries[key], `${locale}:${key}`).toMatch(/\[[^\]]+\]/);
      }
    }
  });

  it("never promise a 10-minute price guarantee (CMD-04 says 15)", () => {
    for (const [locale, entries] of Object.entries(flat)) {
      for (const [key, value] of Object.entries(entries)) {
        expect(value, `${locale}:${key}`).not.toMatch(/\b10\s*(min|minutes)\b/i);
        expect(value, `${locale}:${key}`).not.toMatch(/10\s*(دقائق|دقيقة)/);
      }
    }
    // R205 (ZA4): the minutes come from the catalog; without them the sentence has no number.
    for (const [locale, entries] of Object.entries(flat)) {
      expect(entries["help.questions.price.a"], locale).toContain("{minutes, plural,");
      expect(entries["help.questions.price.aPlain"], locale).not.toMatch(/\d/);
      expect(entries["help.questions.damaged.aPlain"], locale).not.toMatch(/\d/);
    }
  });
});

describe("Arabic plurals", () => {
  it("timeLeftShort is an ICU plural with every Arabic category", () => {
    expect(flat.ar["order.price.timeLeftShort"]).toMatch(
      /^\{minutes, plural, zero \{.+\} one \{.+\} two \{.+\} few \{.+\} many \{.+\} other \{.+\}\}$/,
    );
  });
});

describe("AR-REVIEW.md", () => {
  it("lists every Arabic key (run `pnpm --filter @fastgo/i18n ar-review` after adding keys)", () => {
    const file = readFileSync(new URL("../../AR-REVIEW.md", import.meta.url), "utf8");
    expect(file).toBe(renderArReview(ar as Catalog, fr as Catalog, file));
  });
});

describe("French wording that was wrong in the #157 run (N4, N5)", () => {
  it("N5: the tracking route never elides 'De' before a city (De Ariana, D'Ariana)", () => {
    expect(flat.fr["tracking.route"]).not.toMatch(/\bDe \{from\}/);
    expect(flat.fr["tracking.route"]).toContain("Départ : {from}");
  });

  it("N5: no French line starts with 'De {name}' (a name may start with a vowel: D'Amel)", () => {
    expect(flat.fr["orders.detail.from"]).not.toMatch(/^De \{/);
    expect(flat.fr["orders.detail.fromNoAddress"]).not.toMatch(/^De \{/);
    expect(flat.fr["orders.detail.from"]).toBe("Expéditeur : {name}, {address}");
    expect(flat.fr["orders.detail.to"]).toBe("Destinataire : {name}, {address}");
  });

  it("N4: the address delete dialog agrees with 'adresse' (feminine), the recipient one with the masculine", () => {
    expect(flat.fr["addressBook.removeDialog.addressText"]).toMatch(/^Elle sera retirée/);
    expect(flat.fr["addressBook.removeDialog.recipientText"]).toMatch(/^Il sera retiré/);
    expect(flat.fr["addressBook.removeDialog.text"]).toBeUndefined();
  });
});
