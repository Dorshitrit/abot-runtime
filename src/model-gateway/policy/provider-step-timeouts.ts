// A provider type can have multiple named connections. Compare the adapter type
// of the model doing the work, including when a calibration routes to a writer.
export const CONTROLS_TIMEOUT_BY_PROVIDER_MS: Readonly<Record<string, number>> =
  Object.freeze({ llamacpp: 360_000, ollama: 360_000 });

export function runnerTimeoutForProvider(
  fallbackMs: number,
  defaults: Readonly<Record<string, number>> | undefined,
  provider: string | undefined,
): number {
  if (!defaults || !provider || !Object.hasOwn(defaults, provider)) return fallbackMs;
  return Math.max(fallbackMs, defaults[provider]);
}
