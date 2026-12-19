/** Wraps and unwraps a per-tenant data key with a master key that the provider holds. */
export interface KmsProvider {
  wrapKey(dataKey: Buffer): Promise<string>;
  unwrapKey(wrappedKey: string): Promise<Buffer>;
}
