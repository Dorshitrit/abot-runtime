/** Gateway-owned metadata; never copied from an upstream header or error message. */
export const PROVIDER_CONTEXT_OVERFLOW = "provider_context_overflow_v1";
export const PROVIDER_CONTEXT_OVERFLOW_REPORT_ONLY = "provider_context_overflow_report_only_v1";
export const PROVIDER_CONTEXT_OVERFLOW_HEADER = "x-abot-model-context-overflow";
export type ProviderContextOverflow = typeof PROVIDER_CONTEXT_OVERFLOW | typeof PROVIDER_CONTEXT_OVERFLOW_REPORT_ONLY;

/** A bounded, content-free cause carried by the existing transport error. */
export class ProviderContextOverflowError extends Error {
  readonly code = "model_provider_context_overflow";

  constructor(readonly marker: ProviderContextOverflow = PROVIDER_CONTEXT_OVERFLOW) {
    super("model_provider_context_overflow");
    this.name = "ProviderContextOverflowError";
  }
}

export function readProviderContextOverflow(value: unknown): ProviderContextOverflow | undefined {
  return value === PROVIDER_CONTEXT_OVERFLOW || value === PROVIDER_CONTEXT_OVERFLOW_REPORT_ONLY ? value : undefined;
}

export function providerContextOverflowCause(value: unknown): ErrorOptions | undefined {
  const marker = readProviderContextOverflow(value);
  return marker ? { cause: new ProviderContextOverflowError(marker) } : undefined;
}

/** Only typed causes establish provenance; messages and lookalike objects never do. */
export function providerContextOverflowMarker(error: unknown): ProviderContextOverflow | undefined {
  const seen = new Set<Error>();
  let current = error;
  for (let depth = 0; depth < 8; depth += 1) {
    if (!(current instanceof Error) || seen.has(current)) return undefined;
    if (current instanceof ProviderContextOverflowError) return readProviderContextOverflow(current.marker);
    seen.add(current);
    current = current.cause;
  }
  return undefined;
}

export function isProviderContextOverflowError(error: unknown): boolean {
  return providerContextOverflowMarker(error) !== undefined;
}
