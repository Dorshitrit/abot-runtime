const CONNECTION_ERROR_CODES = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH",
  "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT",
]);

export function isProviderConnectionFailure(error: unknown, depth = 0): boolean {
  if (depth > 4 || !(error instanceof Error)) return false;
  if ("code" in error && typeof error.code === "string" && CONNECTION_ERROR_CODES.has(error.code))
    return true;
  if (isProviderConnectionFailure(error.cause, depth + 1)) return true;
  if (!(error instanceof AggregateError)) return false;
  return error.errors.some((cause: unknown) => isProviderConnectionFailure(cause, depth + 1));
}
