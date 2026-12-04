export const GMAIL_MCP_RESOURCE: "https://gmailmcp.googleapis.com/mcp/v1";
export const DESKTOP_SETUP: string;
type GmailClient = { clientId: string; clientSecret?: string };
export function readDesktopClient(value: unknown): GmailClient;
export function authorizeGmail(client: GmailClient, options: {
  signal: AbortSignal; showAuthorization: (url: string) => void; fetchImpl?: typeof fetch;
}): Promise<GmailClient & { refreshToken: string }>;
export function getGmailAccessToken(
  credentials: { clientId: string; clientSecret?: string; refreshToken: string },
  signal: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<string>;
