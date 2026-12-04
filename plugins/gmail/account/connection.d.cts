export interface GmailCredentials {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly refreshToken: string;
}
export type GmailConnectionStatus = { connected: false } | { connected: true; identity: string };
export function beginConnect(root: string): Promise<string>;
export function completeConnect(root: string, pendingId: string, credentials: GmailCredentials, signal?: AbortSignal): Promise<void>;
export function cancelPendingConnect(root: string, pendingId: string): Promise<void>;
export function isPendingConnect(root: string, pendingId: string): boolean;
export function disconnect(root: string, expectedIdentity?: string): Promise<void>;
export function inspectConnection(root: string): Promise<GmailConnectionStatus>;
export function readConnectionIdentity(root: string): string | undefined;
export function observeConnectionIdentity(root: string, onChange: () => void): () => void;
export function withConnection<T>(
  root: string, expectedIdentity: string, parentSignal: AbortSignal | undefined,
  callback: (credentials: GmailCredentials, signal: AbortSignal, assertCurrent: () => void) => Promise<T> | T,
): Promise<T>;
