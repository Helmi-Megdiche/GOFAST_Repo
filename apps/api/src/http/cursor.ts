/** The 8-4-4-4-12 hex form, for a cursor's id (RV-22: a looser pattern reaches the `uuid` cast, a 500). */
export const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const UUID = new RegExp(`^${UUID_PATTERN}$`);
/** `created_at|id`, the timestamp with microseconds in UTC so no precision is lost. */
export const TIMED_CURSOR = new RegExp(
  `^(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z)\\|(${UUID_PATTERN})$`,
);
