import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { inflateSync } from "node:zlib";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";

// Test only: what a scanner reads on a PDF made by pdfkit. The filled rectangles of each page are drawn on a white page at 203 dpi (a common
// label printer), then decoded. Text is not drawn.

/** A rectangle in points from the top left of its page. */
export type Rect = { x: number; y: number; w: number; h: number };
export type Page = { width: number; height: number; rects: Rect[] };

/** The pages in order, each with the rectangles it draws. */
export function pdfPages(pdf: Buffer): Page[] {
  const source = pdf.toString("latin1");
  const objects = new Map<string, { head: string; at: number }>();
  for (const m of source.matchAll(/^(\d+) 0 obj\r?\n/gm)) {
    const at = m.index + m[0].length;
    const end = source.indexOf("endobj", at);
    const stream = source.indexOf("stream\n", at);
    objects.set(m[1]!, {
      head: source.slice(at, stream >= 0 && stream < end ? stream : end),
      at: stream >= 0 && stream < end ? stream + 7 : -1,
    });
  }
  const pages: Page[] = [];
  for (const { head } of objects.values()) {
    if (!/\/Type \/Page\b/.test(head)) continue;
    const box = /\/MediaBox \[0 0 (\S+) (\S+)\]/.exec(head)!;
    const contents = objects.get(/\/Contents (\d+) 0 R/.exec(head)![1]!)!;
    const body = inflateSync(pdf.subarray(contents.at)).toString("latin1");
    pages.push({
      width: Number(box[1]),
      height: Number(box[2]),
      rects: [...body.matchAll(/^(\S+) (\S+) (\S+) (\S+) re$/gm)].map((m) => ({
        x: Number(m[1]),
        y: Number(m[2]),
        w: Number(m[3]),
        h: Number(m[4]),
      })),
    });
  }
  return pages;
}

let ready: Promise<unknown> | undefined;
const zxing = () =>
  (ready ??= readFile(
    createRequire(import.meta.url).resolve("zxing-wasm/reader/zxing_reader.wasm"),
  ).then((wasm) =>
    prepareZXingModule({
      overrides: { wasmBinary: new Uint8Array(wasm).buffer },
      fireImmediately: true,
    }),
  ));

/** The Code 128 texts a scanner reads, page by page. */
export async function scanPdf(pdf: Buffer): Promise<string[][]> {
  await zxing();
  const scale = 203 / 72;
  const found: string[][] = [];
  for (const page of pdfPages(pdf)) {
    const width = Math.round(page.width * scale);
    const height = Math.round(page.height * scale);
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    for (const r of page.rects)
      for (let y = Math.round(r.y * scale); y < Math.round((r.y + r.h) * scale); y++)
        for (let x = Math.round(r.x * scale); x < Math.round((r.x + r.w) * scale); x++) {
          const i = (y * width + x) * 4;
          data[i] = data[i + 1] = data[i + 2] = 0;
        }
    const read = await readBarcodes({ data, width, height, colorSpace: "srgb" } as ImageData, {
      formats: ["Code128"],
    });
    found.push(read.map((r) => r.text));
  }
  return found;
}
