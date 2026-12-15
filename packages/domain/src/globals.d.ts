// The only globals domain code may use: web standards that exist in every runtime we target
// (browsers, Node 24, Next.js). Declared here by hand because tsconfig has no DOM lib.
declare const CRYPTO_KEY_BRAND: unique symbol;
type CryptoKey = { readonly [CRYPTO_KEY_BRAND]: true };

declare const crypto: {
  getRandomValues<T extends ArrayBufferView>(array: T): T;
  readonly subtle: {
    importKey(
      format: "raw",
      keyData: Uint8Array,
      algorithm: "PBKDF2",
      extractable: boolean,
      usages: "deriveBits"[],
    ): Promise<CryptoKey>;
    deriveBits(
      algorithm: { name: "PBKDF2"; hash: "SHA-256"; salt: Uint8Array; iterations: number },
      baseKey: CryptoKey,
      length: number,
    ): Promise<ArrayBuffer>;
  };
};

declare class URL {
  constructor(url: string, base?: string);
  readonly origin: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}
