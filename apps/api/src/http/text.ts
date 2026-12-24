/**
 * RV-22: a text PostgreSQL refuses inside a `jsonb` value: a NUL, or half of a surrogate pair (half an emoji). In a plain `text`
 * parameter the driver replaces the half by U+FFFD, but `JSON.stringify` keeps it as an escape, and the cast to `jsonb` fails (a 500).
 * Any text of a body that goes into a `jsonb` is checked with this first.
 */
export const jsonbRefuses = (text: string): boolean => /[\0\p{Surrogate}]/u.test(text);
