export const ggufMessages: Readonly<Record<
  "unknown" | "unsupported" | "context" | "split" | "pooling" | "template" | "embeddingFiles" | "missing" | "permission" | "metadata" | "settings", string
>>;
export function safeGgufMessage(value: unknown): string;
