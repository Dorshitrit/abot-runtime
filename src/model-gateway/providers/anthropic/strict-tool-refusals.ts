/**
 * Tool definitions the provider refused to enforce. Its compile limit cannot
 * be computed before a request, so a refusal is the only signal; remembering
 * it makes each such definition cost one refused request, not one per call.
 */
export type AnthropicStrictToolRefusals = Readonly<{
  has(toolName: string, schema: Record<string, unknown>): boolean;
  remember(toolName: string, schema: Record<string, unknown>): void;
}>;

function toolDefinitionKey(toolName: string, schema: Record<string, unknown>): string {
  return `${toolName}\n${JSON.stringify(schema)}`;
}

/** One memory per adapter instance: it lives as long as the gateway process. */
export function createAnthropicStrictToolRefusals(): AnthropicStrictToolRefusals {
  const refusedDefinitions = new Set<string>();
  return Object.freeze({
    has: (toolName, schema) => refusedDefinitions.has(toolDefinitionKey(toolName, schema)),
    remember: (toolName, schema) => { refusedDefinitions.add(toolDefinitionKey(toolName, schema)); },
  });
}
