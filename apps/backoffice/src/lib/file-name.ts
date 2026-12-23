/**
 * The name a file is sent with. The proxy's firewall (Coraza CRS rule 920120) answers 403, with no
 * contract body, to a multipart file name holding `'`, `;` or `=`. `"` and control characters go too.
 * The screen keeps showing the person's own name.
 */
export const wireName = (name: string): string =>
  name.replace(/'/g, "’").replace(/[;="\p{Cc}]/gu, "_");
