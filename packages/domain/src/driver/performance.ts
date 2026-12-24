// What a driver did (BO-11, LIV-11): the roundings shared by the back-office tiles and the driver app. Both round DOWN.

/** A part of a total as a whole percentage, rounded DOWN so that 99,6 % never reads as 100 %. Null when there is no total. */
export const floorPercent = (part: number, total: number): number | null =>
  total > 0 ? Math.floor((part * 100) / total) : null;

/** ESP-07: the average note with one decimal, rounded down and worked in integers. Null when nobody rated. */
export const floorStarsAverage = (starsTotal: number, ratings: number): number | null =>
  ratings > 0 ? Math.floor((starsTotal * 10) / ratings) / 10 : null;
