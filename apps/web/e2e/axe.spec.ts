import { expect, test } from "@playwright/test";
import { axe } from "./helpers";

// T33 T34 (#504, #515): the check itself. Every suite of the three apps uses it, so what it cannot see, no test sees.

const TEXTS = {
  fr: ["Votre colis arrive", "Suivre ma livraison", "Adresse de retrait", "Confirmer"],
  ar: ["طردكم في الطريق", "متابعة التوصيل", "عنوان الاستلام", "تأكيد"],
};

for (const [lang, texts] of Object.entries(TEXTS)) {
  const open = (color: string) => `<!doctype html>
    <html lang="${lang}" dir="${lang === "ar" ? "rtl" : "ltr"}"><head><title>T</title></head>
    <body style="background: rgb(255, 255, 255); font-family: sans-serif"><main><h1>GOFAST</h1>
    ${texts.map((text, i) => `<p id="p${i}" style="color: ${color}">${text}</p>`).join("")}
    </main></body></html>`;

  for (const [name, color, id] of [
    ["in the colour of its background", "rgb(255, 255, 255)", "color-contrast-1-to-1"],
    ["too pale to read", "rgb(200, 200, 200)", "color-contrast"],
  ] as const)
    test(`T34 the axe check reports every text ${name}, in ${lang}`, async ({ page }) => {
      await page.setContent(open(color));
      expect((await axe(page)).map((v) => [v.id, v.nodes])).toEqual([
        [id, texts.map((_, i) => `#p${i}`)],
      ]);
    });

  test(`T34 the axe check accepts dark text on white, in ${lang}`, async ({ page }) => {
    await page.setContent(open("rgb(30, 30, 30)"));
    expect(await axe(page)).toEqual([]);
  });
}
