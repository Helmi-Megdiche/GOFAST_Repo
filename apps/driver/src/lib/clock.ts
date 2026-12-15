/** The one place that reads the clock (epoch ms). Tests move it with a fake timer; domain rules take it as `at`. */
export function now(): number {
  return Date.now();
}
