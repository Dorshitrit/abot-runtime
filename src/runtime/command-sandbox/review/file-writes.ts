import { join } from "node:path";
import { isSandboxReceiptPath } from "../../../plugin-contract/sandbox-writeback.js";
import { isRecord } from "../../validation/strict-record.js";
import { readConversationFiles } from "./conversation-files.js";

/** Tool metadata locates a host receipt. Only the request-bound manifest establishes which writes landed. */
export function createSandboxFileWriteReader(runtimeDir: string, sessionId: string, requestId: string) {
  const stateDir = join(runtimeDir, "command-sandbox");
  return async (data: unknown) => {
    if (!isRecord(data) || !isRecord(data.eventMeta)) return;
    const receipt = data.eventMeta.sandboxFiles;
    if (!isRecord(receipt) || receipt.source !== "local" || receipt.temporary !== false ||
        typeof receipt.fileReceiptId !== "string") return;
    // The optional UI manifest may have expired. Keep the original execution evidence in that case.
    const manifest = await readConversationFiles(stateDir, sessionId, requestId, receipt.fileReceiptId)
      .catch(() => undefined);
    if (!manifest || manifest.temporary !== false || manifest.changeSetId !== receipt.changeSetId) return;
    const paths: string[] = [];
    let omitted = 0;
    for (const file of manifest.files) {
      if (file.state !== "applied" || (file.operation !== "created" && file.operation !== "modified")) continue;
      if (isSandboxReceiptPath(file.path)) paths.push(file.path);
      else omitted++;
    }
    if (paths.length) return { paths, omitted };
  };
}
