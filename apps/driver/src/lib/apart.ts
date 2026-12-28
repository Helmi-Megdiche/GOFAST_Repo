/**
 * A name, a street or a note inside a sentence: it keeps its own direction, so "Amel B." in Arabic does not become ".Amel B" and
 * "12 rue de Marseille" keeps its number in front. Where the text stands alone in its element, use <bdi>.
 */
export const apart = (text: string) => `\u2068${text}\u2069`;
