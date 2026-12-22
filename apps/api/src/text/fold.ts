/** Case and accents do not count (Arabic marks included). Shared by the merchant import and the zone names it looks up. */
export const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
