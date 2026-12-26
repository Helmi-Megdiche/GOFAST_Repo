import type * as bidiModule from "./bidi.ts";

/**
 * The characters the pages of `canvas.ts` measured or drew: their work, the same on every machine, unlike a time. A test file counts
 * them with `vi.mock("<path>/bidi.ts", countMeasured)`, since every text to measure or draw goes through `visualRuns` first.
 */
export const measured = { characters: 0 };
/** The texts themselves, in order: what a page was asked to draw. */
export const drawn: string[] = [];
/** Far above any page of these tests (1.6 million at most): slow code is stopped here, not after minutes. */
const MOST = 5_000_000;

let stopAt = Infinity;

type Bidi = typeof bidiModule;

export async function countMeasured(original: () => Promise<unknown>): Promise<Bidi> {
  const bidi = (await original()) as Bidi;
  return {
    ...bidi,
    visualRuns: (...args: Parameters<Bidi["visualRuns"]>) => {
      measured.characters += args[0].length;
      drawn.push(args[0]);
      if (measured.characters > stopAt) throw new Error(`more than ${MOST} characters measured`);
      return bidi.visualRuns(...args);
    },
  };
}

/** The characters measured or drawn by `work`. */
export async function charactersOf(work: () => Promise<unknown>): Promise<number> {
  const before = measured.characters;
  stopAt = before + MOST;
  try {
    await work();
  } finally {
    stopAt = Infinity;
  }
  return measured.characters - before;
}
