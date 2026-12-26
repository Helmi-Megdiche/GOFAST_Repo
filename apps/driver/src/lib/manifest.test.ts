import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PWA_BACKGROUND_COLOR, PWA_THEME_COLOR } from "@fastgo/ui";

const root = path.resolve(import.meta.dirname, "../..");
const read = (name: string) => readFileSync(path.join(root, name));
const manifest = JSON.parse(read("public/manifest.webmanifest").toString("utf8")) as {
  icons: { src: string; sizes: string; type: string; purpose?: string }[];
} & Record<string, unknown>;
/** Width and height of a PNG, from its header. */
const size = (file: Buffer) => `${file.readUInt32BE(16)}x${file.readUInt32BE(20)}`;

describe("LIV-01 ZC2 the web app manifest", () => {
  it("LIV-01 installs the whole app under its name, in the colours of the tokens", () => {
    expect(manifest).toMatchObject({
      id: "/",
      start_url: "/",
      scope: "/",
      display: "standalone",
      name: "GOFAST Livreur",
      short_name: "GOFAST Livreur",
      lang: "fr",
      theme_color: PWA_THEME_COLOR,
      background_color: PWA_BACKGROUND_COLOR,
    });
  });

  it("LIV-01 every icon is there with the stated size", () => {
    expect(manifest.icons.map((i) => [i.sizes, i.purpose ?? "any"])).toEqual([
      ["192x192", "any"],
      ["512x512", "any"],
      ["512x512", "maskable"],
    ]);
    for (const icon of manifest.icons) {
      expect(size(read(`public${icon.src}`))).toBe(icon.sizes);
      expect(icon.type).toBe("image/png");
    }
  });

  it("LIV-01 the page names the manifest (with the staging password), the icon and the title", () => {
    const html = read("index.html").toString("utf8");
    expect(html).toContain(
      '<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />',
    );
    expect(html).toContain('<link rel="apple-touch-icon" href="/brand/apple-touch-icon.png" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="GOFAST Livreur" />');
  });
});
