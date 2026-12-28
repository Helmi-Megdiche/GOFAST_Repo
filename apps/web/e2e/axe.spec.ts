import { axe } from "./helpers";
import { expect, test } from "./texts";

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

test("X2 the axe check reports a button whose text goes past its edge, sideways or below", async ({
  page,
}) => {
  const button = (id: string, style: string) =>
    `<p><button id="${id}" style="display: inline-flex; width: 120px; height: 24px; padding: 0; border: 0; color: rgb(30, 30, 30); background: rgb(255, 255, 255); font: 14px sans-serif; ${style}">${id} Confirmer la modification du prix</button></p>`;
  await page.setContent(`<!doctype html><html lang="fr"><head><title>T</title></head><body><main><h1>GOFAST</h1>
    ${button("sideways", "white-space: nowrap")}${button("below", "white-space: normal")}${button("fits", "width: 400px")}
    </main></body></html>`);
  const found = (await axe(page)).filter((finding) => finding.id === "text-spills");
  expect(found.flatMap((finding) => finding.nodes)).toEqual([
    "sideways Confirmer la modification du prix",
    "below Confirmer la modification du prix",
  ]);
});
