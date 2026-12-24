import type { TokenVault } from "@fastgo/native/session-token";

/** A DEV build in a plain browser only: there is no Keystore. `check:dist` fails a release bundle that holds this key. */
const KEY = "fg-client-dev-token";

export function createDevTokenVault(): TokenVault {
  return {
    async read() {
      const value = window.sessionStorage.getItem(KEY);
      return value === null ? null : { token: value };
    },
    async write({ token }) {
      window.sessionStorage.setItem(KEY, token);
    },
    async clear() {
      window.sessionStorage.removeItem(KEY);
    },
  };
}
