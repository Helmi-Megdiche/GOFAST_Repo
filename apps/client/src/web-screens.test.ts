// @vitest-environment node
// A website change that the app cannot pack is seen here, before the screens of XC11 to XC13 mount them.
import { readdirSync } from "node:fs";
import path from "node:path";
import { build } from "vite";
import { expect, it } from "vitest";

const WEB = path.resolve(import.meta.dirname, "../../web/src/components");
const FOLDERS = [
  "account",
  "order",
  "auth",
  "rating",
  "tracking",
  "map",
  "legal",
  "contact",
  "help",
];

it(
  "APP-01 the app's vite config packs every client-space component of the website",
  { timeout: 60_000 },
  async () => {
    const files = FOLDERS.flatMap((folder) =>
      readdirSync(path.join(WEB, folder))
        .filter((name) => /\.tsx?$/.test(name) && !name.includes(".test."))
        .map((name) => path.join(WEB, folder, name)),
    );
    expect(files.length).toBeGreaterThan(50);
    const entry = "virtual:web-screens";
    const result = await build({
      root: path.resolve(import.meta.dirname, ".."),
      configFile: path.resolve(import.meta.dirname, "../vite.config.ts"),
      logLevel: "silent",
      mode: "production",
      plugins: [
        {
          name: "web-screens",
          resolveId: (id) => (id === entry ? `\0${entry}` : null),
          load: (id) =>
            id === `\0${entry}`
              ? files.map((file, i) => `export * as m${i} from ${JSON.stringify(file)};`).join("\n")
              : null,
        },
      ],
      build: {
        write: false,
        minify: false,
        rolldownOptions: { input: entry, preserveEntrySignatures: "strict" },
      },
    });
    const chunks = [result].flat().flatMap((r) => ("output" in r ? r.output : []));
    const packed = new Set(chunks.flatMap((c) => ("moduleIds" in c ? c.moduleIds : [])));
    expect(files.filter((file) => !packed.has(file))).toEqual([]);
  },
);
