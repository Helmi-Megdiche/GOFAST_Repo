/** ZA3: what the API reads from its settings, for the mock only (their first values). */
export const MOCK_DELIVERY_ATTEMPTS_MAX = 2;
/** D8: the declared value above which the code is required; null, none. */
export const MOCK_CODE_VALUE_THRESHOLD_MILLIMES: number | null = null;

/** ZA4: the times the pages announce (R205, R801, R804, FE-02). */
export const MOCK_TERMS = {
  quoteValidityMinutes: 15,
  claimReportDelayHours: 48,
  claimAnswerHours: 48,
  promiseExpressHours: 12,
  promiseStandardDays: 1,
};
export const MOCK_QUOTE_VALIDITY_MS = MOCK_TERMS.quoteValidityMinutes * 60_000;
/** R208: the gap tolerated between the declared and the measured weight. */
export const MOCK_WEIGHT_TOLERANCE = { flatG: 500, flatUpToG: 5000, percent: 10 };
/** R802: the most an order without a declared value gets. */
export const MOCK_CLAIM_FLAT_CAP_MILLIMES = 100_000;
/** R804: how long a closed claim can be reopened. */
export const MOCK_CLAIM_REOPEN_DAYS = 30;
