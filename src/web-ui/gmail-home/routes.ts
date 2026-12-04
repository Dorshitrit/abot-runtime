import { AccountHomeRoutes, assertFields, identifier } from "../plugin-home/account-routes.js";
import { hasGmailHomeAccess, loadGmailHomePlugin, type GmailHomePlugin } from "./plugin.js";

export class GmailHomeRoutes extends AccountHomeRoutes<ReturnType<GmailHomePlugin["createGmailHomeService"]>> {
  constructor(root: string, getConfigPath: () => string | undefined, permitted = hasGmailHomeAccess, load = loadGmailHomePlugin) {
    super("gmail", "Gmail", root, getConfigPath, permitted, () => {
      const plugin = load();
      return { create: plugin.createGmailHomeService, HomeError: plugin.GmailHomeError };
    }, {
      inbox: { method: "GET", query: "identity", read: (service, query, _body, signal) =>
        service.inbox(identifier(query.get("identity")), signal) },
      thread: { method: "POST", async read(service, _query, body, signal) {
        assertFields(body, ["identity", "threadId", "messageId"]);
        return { message: await service.message(identifier(body.identity), identifier(body.threadId), identifier(body.messageId), signal) };
      } },
    });
  }
}
