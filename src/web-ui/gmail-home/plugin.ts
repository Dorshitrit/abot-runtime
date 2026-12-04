import { hasBundledHomeAccess, loadBundledHomePlugin, type AccountHomeService, type HomeErrorClass, type Projection } from "../plugin-home/bundled-account.js";

export type GmailHomePlugin = {
  createGmailHomeService(root: string): AccountHomeService & {
    inbox(identity: string, signal: AbortSignal): Promise<Projection>;
    message(identity: string, threadId: string, messageId: string, signal: AbortSignal): Promise<Projection>;
  };
  GmailHomeError: HomeErrorClass;
};

export function loadGmailHomePlugin() {
  return loadBundledHomePlugin<GmailHomePlugin>("gmail");
}

export function hasGmailHomeAccess(root: string, configPath?: string) {
  return hasBundledHomeAccess("gmail", ["gmail_search", "gmail_read_thread"], root, configPath);
}
