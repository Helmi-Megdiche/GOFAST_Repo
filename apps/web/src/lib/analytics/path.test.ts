import { describe, expect, it } from "vitest";
import { analyticsPath, orderStepSlug, scrubReferrer } from "./path";

describe("FE-09 analyticsPath", () => {
  const tracked: [string, string][] = [
    ["/fr", "/fr"],
    ["/fr/", "/fr"],
    ["/ar/services", "/ar/services"],
    ["/en/commercants/", "/en/commercants"],
    ["/fr/zones", "/fr/zones"],
    ["/fr/aide", "/fr/aide"],
    ["/fr/contact", "/fr/contact"],
    ["/fr/livreur", "/fr/livreur"],
    ["/fr/installer", "/fr/installer"],
    ["/fr/suivi", "/fr/suivi"],
    ["/fr/legal/cookies", "/fr/legal/cookies"],
    ["/ar/legal/cgv", "/ar/legal/cgv"],
    ["/fr/commander", "/fr/commander"],
    ["/fr/commander/expediteur", "/fr/commander/expediteur"],
    ["/ar/commander/destinataire", "/ar/commander/destinataire"],
    ["/en/commander/colis", "/en/commander/colis"],
    ["/fr/commander/service", "/fr/commander/service"],
    ["/fr/commander/verification", "/fr/commander/verification"],
    ["/fr/commander/code", "/fr/commander/code"],
    ["/fr/commander/confirmation", "/fr/commander/confirmation"],
    ["/fr/commander/hors-zone", "/fr/commander/hors-zone"],
    // A query or a hash never reaches the result, even if a caller passes the whole URL.
    ["/fr/commander/confirmation?n=FG-AAAA-BBBB", "/fr/commander/confirmation"],
    ["/fr/services#prix", "/fr/services"],
    // A tracking code after /suivi is cut off.
    ["/fr/suivi/FG-AAAA-BBBB", "/fr/suivi"],
    ["/ar/suivi/anything/else", "/ar/suivi"],
  ];
  it.each(tracked)("tracks %s as %s", (input, expected) => {
    expect(analyticsPath(input)).toBe(expected);
  });

  const untracked = [
    "",
    "/",
    "/de/services",
    "/fr/compte",
    "/fr/compte/commandes/FG-AAAA-BBBB",
    "/fr/pro",
    "/fr/pro/commandes",
    "/fr/pro/commandes/FG-5A1C-0002",
    "/fr/d/token123",
    "/fr/stop/token123",
    "/en/d/abc/def",
    "/fr/connexion",
    "/fr/inscription",
    "/fr/rejoindre",
    "/fr/code",
    "/fr/mot-de-passe",
    "/fr/mot-de-passe/nouveau",
    "/fr/google-telephone",
    "/fr/dev/ui",
    "/fr/reclamations/nouvelle",
    "/fr/no-such-page",
    "/fr/legal",
    "/fr/legal/a/b",
    "/fr/commander/inconnu",
    "/fr/services/extra",
    "/robots.txt",
  ];
  it.each(untracked)("does not track %j", (input) => {
    expect(analyticsPath(input)).toBeNull();
  });
});

describe("FE-09 orderStepSlug", () => {
  it.each([
    ["/fr/commander/expediteur", "expediteur"],
    ["/ar/commander/colis", "colis"],
    ["/fr/commander/hors-zone", "hors-zone"],
    ["/fr/commander", "entree"],
  ])("%s -> %s", (input, expected) => {
    expect(orderStepSlug(input)).toBe(expected);
  });
  it.each(["/fr/commander/confirmation", "/fr/services", "/fr/compte"])("%s -> null", (input) => {
    expect(orderStepSlug(input)).toBeNull();
  });
});

describe("FE-09 scrubReferrer", () => {
  const origin = "https://fastgo.example";
  it.each([
    ["", ""],
    ["not a url", ""],
    ["https://www.google.com/search?q=livraison+tunis", "https://www.google.com/"],
    ["https://fastgo.example/fr/services?x=1#a", "https://fastgo.example/fr/services"],
    ["https://fastgo.example/fr/suivi/FG-AAAA-BBBB", "https://fastgo.example/fr/suivi"],
    ["https://fastgo.example/fr/compte/profil", ""],
    ["https://fastgo.example/fr/d/token", ""],
  ])("%j -> %j", (input, expected) => {
    expect(scrubReferrer(input, origin)).toBe(expected);
  });
});
