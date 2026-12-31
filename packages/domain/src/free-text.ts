/** PROVISIONAL (security pass 31 Dec 2026, cahier silent). Honest scripts need 5 or 6 at most (Burmese), Arabic with tashkeel 3. */
export const MAX_COMBINING_MARKS = 8;

/** U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069: they change the order text is shown in, and show nothing themselves. */
const DIRECTION_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/** A run of combining marks. A character that shows nothing (a joiner) is read over: the marks after it land on the same letter. */
const MARKS = /\p{M}[\p{M}\p{Default_Ignorable_Code_Point}]*/gu;
const MARK = /\p{M}/u;

/**
 * SEC8: a text a person typed, as it is stored: no direction control, and at most MAX_COMBINING_MARKS combining marks in a row (the ones
 * after are dropped), so that it reads in the same order and stays on its line on every screen. Nothing else changes: no trim, no
 * normalisation, and Arabic with tashkeel, accents written as marks and emoji sequences come through as they are.
 */
export function cleanFreeText(text: string): string {
  return text.replace(DIRECTION_CONTROLS, "").replace(MARKS, (run) => {
    let marks = 0;
    let out = "";
    for (const c of run) if (!MARK.test(c) || ++marks <= MAX_COMBINING_MARKS) out += c;
    return out;
  });
}
