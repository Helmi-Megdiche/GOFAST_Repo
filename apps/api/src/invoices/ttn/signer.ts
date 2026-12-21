/** FIN-03: signs the TEIF file before it is sent. */
export interface TeifSigner {
  sign(xml: string): Promise<string>;
}

/**
 * PROVISIONAL (INV8): returns the XML unchanged. The XAdES signature needs GOFAST's ANCE / TunTrust certificate, not available yet; a real
 * signer replaces this one without any change to the outbox.
 */
export class UnsignedSigner implements TeifSigner {
  async sign(xml: string): Promise<string> {
    return xml;
  }
}
