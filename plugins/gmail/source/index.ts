import { defineRuntimePlugin, failureResult } from "../../../src/plugin-sdk/index.js";
import { readConnectionIdentity } from "../account/connection.cjs";
import { randomUUID } from "node:crypto";
import { loadReview } from "./read-approval.js";
import { createGmailReadHandler } from "./read-handler.js";
import { createGmailHomeService } from "./home-service.js";
import { GmailHomeError } from "./home-error.js";
import { prepareMorningClock } from "./morning-search.js";

const unavailable = async () => failureResult({
  errorCode: "gmail_connection_required",
  message: "Connect Gmail locally and start a new request to read mail.",
});

function availableIdentity(root: string): string | undefined {
  try {
    return readConnectionIdentity(root);
  } catch {
    // An unreadable private credential store only disables Gmail in this catalog.
    return undefined;
  }
}

const gmailPlugin = defineRuntimePlugin(({ rootDir }) => ({
  handlers: { gmail_search: unavailable, gmail_read_thread: unavailable },
  async discoverCapabilities(selected) {
    if (!availableIdentity(rootDir)) return [];
    return selected.map(({ definition }) => definition.name);
  },
  async prepareRequest(selected, context) {
    const requestOwner = context?.requestId ?? randomUUID();
    const identity = availableIdentity(rootDir);
    const clock = prepareMorningClock(context?.requestState);
    if (!identity) return [];
    return selected.map((module) => ({
      ...module,
      adapter: {
        async executionBinding(call, host) {
          if (availableIdentity(rootDir) !== identity)
            throw new Error("The Gmail account was disconnected or replaced. Start a new request.");
          if (call.params.action !== "review") return { identity };
          const review = await loadReview(rootDir, identity, host.sessionId ?? requestOwner, call.tool, call.params);
          if (!review.selection) return { identity: review.binding };
          const { scope, question, details } = review.selection;
          return { identity: review.binding, requiresApproval: true,
            metadata: { instruction: scope, displayTarget: question, inputPreview: details } };
        },
      },
      implementation: createGmailReadHandler(rootDir, identity, module.definition.name, requestOwner, clock),
    }));
  },
}));

export default Object.assign(gmailPlugin, { createGmailHomeService, GmailHomeError });
