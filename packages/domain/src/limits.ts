/**
 * Attachment limit for the contact form (FE-06), carried over to the driver application form
 * because the spec gives none for it. "5 MB" is read as 5 x 1024 x 1024 bytes (assumption).
 */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

/**
 * SEC8 (FE-05), PROVISIONAL (security pass 31 Dec 2026, cahier silent): what the files one driver application holds may weigh in
 * all, a replaced one no longer counting: six papers of MAX_ATTACHMENT_BYTES. The SQL repeats it (0213).
 */
export const MAX_DRIVER_APPLICATION_BYTES = 30 * 1024 * 1024;
