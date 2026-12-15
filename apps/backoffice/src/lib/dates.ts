/** A calendar date (YYYY-MM-DD) as an instant that is the same day in Africa/Tunis, for the shared date formatter. */
export const dateOnlyToInstant = (date: string): string => `${date}T12:00:00Z`;
