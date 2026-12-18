/**
 * Runs `fn` once `wait` ms after the last `call`, but never later than `maxWait` ms after the first call of a burst: a steady stream of
 * calls less than `wait` apart still runs about every `maxWait`, and the last call is always followed by a run.
 */
export function createDebounce(fn: () => void, wait: number, maxWait: number) {
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let cap: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    clearTimeout(quiet);
    clearTimeout(cap);
    quiet = cap = undefined;
    fn();
  };
  return {
    call() {
      clearTimeout(quiet);
      quiet = setTimeout(run, wait);
      cap ??= setTimeout(run, maxWait);
    },
    cancel() {
      clearTimeout(quiet);
      clearTimeout(cap);
      quiet = cap = undefined;
    },
  };
}
