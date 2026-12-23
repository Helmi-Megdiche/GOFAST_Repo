/**
 * How `/v1/live` is reached. Empty in the browser (same origin, the cookie); `lib/data` sets it in the native app. Apart from
 * `lib/data/index.ts` so that a screen test that mocks the ports keeps the default.
 */
export type LiveChannel = { url?: () => string; protocols?: () => string[] | null };

let channel: LiveChannel = {};

export const setLiveChannel = (next: LiveChannel) => {
  channel = next;
};
export const liveChannel = (): LiveChannel => channel;
