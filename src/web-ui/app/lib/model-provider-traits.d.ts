export type ModelProviderTraits = Readonly<{
  label?: string;
  credentialEnvironment?: string;
  defaultAddress?: string;
  discoversModels?: boolean;
  contextWindowTokens?: number;
  contextWindowLimits?: Readonly<Record<string, number>>;
  supportedModels?: readonly string[];
  promptCacheHelp?: string;
}>;

export function modelProviderTraits(type: string): ModelProviderTraits;
export function modelProviderTypes(): string[];
export function isKnownModelProviderType(type: string): boolean;
export function modelProviderLabel(type: string): string;
export function usesProviderApiKey(type: string): boolean;
export function supportsProviderPromptCache(type: string): boolean;
export function discoversProviderModels(type: string): boolean;
