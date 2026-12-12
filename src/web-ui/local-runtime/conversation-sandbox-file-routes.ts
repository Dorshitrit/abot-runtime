import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import { connectCompanionSandboxReviews } from "../../computer-access/companion/sandbox-review-client.js";
import { digest } from "../../runtime/command-sandbox/review/contracts.js";
import { applySandboxReviewFile, discardSandboxReview, downloadSandboxPatch } from "../../runtime/command-sandbox/review/store.js";
import { readConversationFile } from "./conversation-file-content.js";
import { isLocalNativeFileRequest } from "./conversation-file-native-request.js";
import { conversationRevealLabel } from "./conversation-file-reveal.js";
import { conversationDownloadDisposition, ConversationFileError } from "./conversation-file-format.js";
import { missingFile, readConversationSandboxGroup, readConversationSandboxScope,
  type ConversationSandboxScope, type SandboxFileGroup, type SandboxFileRegistry, type SandboxFileRow } from "./conversation-sandbox-files.js";
import { hasSameOrigin } from "./config-mutation-request.js";
import { sendJson } from "./http.js";
import { consumeConfirmation, issueConfirmation, sendWriteResult } from "./sandbox-review-authority.js";
import { revealSandboxFile, sandboxRevealTarget, type SandboxRevealOptions } from "./conversation-sandbox-reveal.js";
import { dialogLifetime, frameReviewAddress, hasReviewHostAuthority, hasReviewShell, reviewOrigin, verifyFrameReviewAddress } from "./sandbox-review-grants.js";
import { sandboxReviewBackupAccess } from "./sandbox-review-backup.js";

const route = "/web-api/chat/sandbox-files";
const keys = ["environment", "sessionId", "requestId", "executionId", "generation", "file", "action", "frame"];
const readable = new Set(["preview", "download", "patch"]);
const writing = new Set(["apply", "discard", "reveal"]);
type ScopeParams = {environment: string; sessionId: string; requestId: string};
type Options = {defaultEnvironmentId: string; rootDir?: string; sandboxReveal?: SandboxRevealOptions};
function reference(params: URLSearchParams, key: string): string {
  const value = params.get(key);
  if (!value || value.length > 300 || /[\\/\p{Cc}]/u.test(value)) missingFile();
  return value;
}
function denied(): never { throw new ConversationFileError("sandbox_file_action_denied", 403, "Reopen the file in this conversation and try again."); }
function binding(scope: ConversationSandboxScope, group: SandboxFileGroup) {
  const {receipt} = group;
  return JSON.stringify([scope.stateDir, scope.session.id, scope.session.project, scope.generation, digest(JSON.stringify(receipt))]);
}
function isCompanionSet(group: SandboxFileGroup) {
  const r = group.receipt;
  return r.source === "companion" && !!r.hostId && !!r.connectionId && !!r.changeSetId;
}
function confirmationBinding(scope: string, address: string) { return JSON.stringify([scope, address]); }
function revealBinding(scope: string, address: string, row: SandboxFileRow, target: NonNullable<ReturnType<typeof sandboxRevealTarget>>) {
  return JSON.stringify([scope, address, row.path, row.operation, target.kind, target.sha]);
}
function present(group: SandboxFileGroup, scope: ConversationSandboxScope, ref: ScopeParams, origin: string, revealLabel?: string) {
  const authority = binding(scope, group);
  const sign = frameReviewAddress(origin, authority, Date.now() + dialogLifetime);
  const hasSet = !!group.review || isCompanionSet(group);
  const address = (action: string, index?: number) => {
    const q = new URLSearchParams({...ref, generation: scope.generation, executionId: group.receipt.executionId, action});
    if (index !== undefined) q.set("file", String(index));
    const path = route + "?" + q.toString();
    return action === "preview" ? path : sign(path, writing.has(action) ? "POST" : "GET");
  };
  const discardUrl = hasSet ? address("discard") : undefined;
  const discardToken = discardUrl && issueConfirmation(confirmationBinding(authority, discardUrl));
  const patchUrl = hasSet && !group.review?.exportOnly ? address("patch") : undefined;
  return group.rows.map((row, index) => {
    const readableFile = row.snapshot || row.retainedText !== undefined || (row.recorded?.fileOutput && row.recorded.sha256);
    const applyUrl = row.state === "pending" ? address("apply", index) : undefined;
    const reveal = revealLabel ? sandboxRevealTarget(group, scope, row) : undefined;
    const revealUrl = reveal && address("reveal", index);
    const rename = row.snapshot?.rename ?? row.recorded?.rename;
    return {executionId: group.receipt.executionId, path: row.path, operation: row.operation, state: row.state,
      ...(row.state === "unavailable" && row.snapshot?.status === "applying" ? {writeOutcomeUnconfirmed: true} : {}),
      ...(rename ? {rename} : {}),
      ...(row.state === "patch-only" && row.snapshot?.downloadOnly ? {downloadOnlyReason: row.snapshot.downloadOnly} : {}),
      ...(readableFile ? {previewUrl: address("preview", index)} : {}),
      ...(readableFile && row.snapshot?.after !== null ? {downloadUrl: address("download", index)} : {}),
      ...(patchUrl ? {patchUrl} : {}),
      ...(discardUrl ? {discardUrl, discardToken} : {}),
      ...(reveal && revealUrl ? {revealLabel, revealUrl, revealToken: issueConfirmation(revealBinding(authority, revealUrl, row, reveal))} : {}),
      ...(applyUrl ? {applyUrl, applyToken: issueConfirmation(confirmationBinding(authority, applyUrl))} : {})};
  });
}
function download(res: ServerResponse, name: string, bytes: Buffer) {
  res.writeHead(200, {"content-type": "application/octet-stream", "content-length": String(bytes.length),
    "content-disposition": conversationDownloadDisposition(name)});
  res.end(bytes);
}
async function fileContent(row: SandboxFileRow, scope: ConversationSandboxScope) {
  if (row.retainedText !== undefined) return {content: row.retainedText};
  if (row.snapshot) return {content: row.snapshot.after ?? row.snapshot.before ?? "",
    before: row.snapshot.before, after: row.snapshot.after};
  const saved = row.recorded;
  if (!saved?.fileOutput || !saved.sha256 || row.state !== "applied" || saved.fileOutput.relativePath !== row.path) missingFile();
  const {bytes} = await readConversationFile(saved.fileOutput, scope.paths, "download");
  if (!bytes || digest(bytes) !== saved.sha256) missingFile();
  return {content: new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes)};
}
/** The request's recorded tool receipt selects the immutable proposal; browser paths never select a host file. */
export async function handleConversationSandboxFiles(req: IncomingMessage, res: ServerResponse, url: URL,
  registry: SandboxFileRegistry, options: Options) {
  const post = req.method === "POST";
  res.setHeader("cache-control", "private, no-store");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("cross-origin-resource-policy", "same-origin");
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once("close", abort);
  try {
    if (!hasReviewHostAuthority(req, false) || req.headers["sec-fetch-site"] !== "same-origin" || !hasSameOrigin(req)) denied();
    const params = url.searchParams;
    if ([...params.keys()].some(k => !keys.includes(k) || params.getAll(k).length !== 1)) missingFile();
    const ref = {environment: reference(params, "environment"), sessionId: reference(params, "sessionId"), requestId: reference(params, "requestId")};
    const action = params.get("action"), token = params.get("frame");
    const navigation = req.headers["sec-fetch-mode"] === "navigate";
    const browserRead = req.method === "GET" && req.headers["sec-fetch-dest"] === "empty" &&
      ["same-origin", "cors"].includes(String(req.headers["sec-fetch-mode"]));
    const shell = req.headers["x-abot-review-shell"];
    const trustedFetch = browserRead && typeof shell === "string" && hasReviewShell(req, shell);
    if (browserRead && !trustedFetch && (!action || readable.has(action))) {
      sendJson(res, 403, {ok: false, error: "sandbox_file_shell_refresh_required",
        message: "Reopen this chat to reconnect to its files."});
      return;
    }
    if (!trustedFetch && (!token || !action || !navigation || req.headers["sec-fetch-user"] !== "?1")) denied();
    if (post ? !action || !writing.has(action) || req.headers["sec-fetch-dest"] !== "iframe" :
      req.method !== "GET" || (!!action && !readable.has(action))) denied();
    if ((!action || action === "preview") && !trustedFetch) denied();
    const load = () => readConversationSandboxScope(registry, options.defaultEnvironmentId, ref.environment, ref.sessionId, ref.requestId);
    const scope = await load();
    const origin = reviewOrigin(req);
    const revealLabel = isLocalNativeFileRequest(req) ? conversationRevealLabel(options.sandboxReveal?.platform) : undefined;
    if (!action) {
      if (params.size !== 3) missingFile();
      const files = [];
      for (const receipt of scope.receipts) {
        const group = await readConversationSandboxGroup(scope, receipt, controller.signal);
        files.push(...present(group, scope, ref, origin, revealLabel));
      }
      sendJson(res, 200, {ok: true, files});
      return;
    }
    const executionId = reference(params, "executionId");
    const receipt = scope.receipts.find(item => item.executionId === executionId);
    if (!receipt || scope.generation !== reference(params, "generation")) missingFile();
    const group = await readConversationSandboxGroup(scope, receipt);
    const authority = binding(scope, group), original = url.pathname + url.search;
    if (token) {
      const unsigned = new URL(url);
      unsigned.searchParams.delete("frame");
      if (!verifyFrameReviewAddress(origin, authority, req.method!, unsigned, token)) denied();
    } else if (!trustedFetch || action !== "preview") denied();
    const setAction = action === "discard" || action === "patch";
    if (setAction === params.has("file")) missingFile();
    const rawIndex = params.get("file") ?? "";
    const row = /^(?:0|[1-9]\d{0,2})$/u.test(rawIndex) ? group.rows[Number(rawIndex)] : undefined;
    if (!setAction && !row) missingFile();
    const reveal = action === "reveal" && row && sandboxRevealTarget(group, scope, row);
    if (action === "reveal" && !reveal) missingFile();
    if (post && !await consumeConfirmation(req, reveal ? revealBinding(authority, original, row!, reveal) : confirmationBinding(authority, original))) denied();
    const assertCurrent = async () => {
      const latest = await load();
      const same = latest.receipts.find(item => item.executionId === executionId);
      if (!same || latest.generation !== scope.generation || latest.stateDir !== scope.stateDir ||
          JSON.stringify(latest.session.project) !== JSON.stringify(scope.session.project) ||
          JSON.stringify(same) !== JSON.stringify(receipt)) missingFile();
      controller.signal.throwIfAborted();
      return latest;
    };
    if (action === "reveal") {
      if (!revealLabel) denied();
      if (!reveal) missingFile();
      const validate = async () => {
        const latest = await assertCurrent(), current = await readConversationSandboxGroup(latest, receipt);
        const file = current.rows[Number(rawIndex)];
        if (file?.path !== row!.path || file.state !== row!.state || file.operation !== row!.operation) missingFile();
        const bound = sandboxRevealTarget(current, latest, file);
        if (!bound || bound.kind !== reveal.kind || bound.sha !== reveal.sha) missingFile();
        controller.signal.throwIfAborted();
      };
      await validate();
      await revealSandboxFile(reveal, scope, row!, JSON.stringify([authority, ref.requestId, rawIndex]), validate, options.sandboxReveal);
      sendWriteResult(res, 200, "Shown in folder.");
      return;
    }
    if (action === "preview" || action === "download") {
      const data = await fileContent(row!, scope);
      await assertCurrent();
      if (action === "preview") sendJson(res, 200, {ok: true, ...data});
      else {
        if (row!.snapshot?.after === null) missingFile();
        download(res, basename(row!.path), Buffer.from(data.content));
      }
      return;
    }
    if (!receipt.changeSetId || (!group.review && !isCompanionSet(group))) missingFile();
    await assertCurrent();
    if (receipt.source === "companion") {
      if (!setAction) missingFile();
      const peer = await connectCompanionSandboxReviews(options.rootDir ?? process.cwd(),
        {hostId: receipt.hostId!, connectionId: receipt.connectionId!});
      await assertCurrent();
      if (action === "patch") {
        const patch = await peer.download(receipt.changeSetId, controller.signal);
        await assertCurrent();
        download(res, "companion-" + receipt.changeSetId.slice(0, 12) + ".patch", patch);
        return;
      }
      await peer.discard(receipt.changeSetId, controller.signal);
    } else if (action === "patch") {
      if (group.review!.exportOnly) missingFile();
      const patch = await downloadSandboxPatch(scope.stateDir, receipt.changeSetId);
      await assertCurrent();
      download(res, "sandbox-" + receipt.changeSetId.slice(0, 12) + ".patch", Buffer.from(patch));
      return;
    } else if (action === "apply") {
      if (row?.state !== "pending" || row.reviewIndex === undefined) missingFile();
      await applySandboxReviewFile(scope.stateDir, receipt.changeSetId, row.reviewIndex,
        sandboxReviewBackupAccess(registry.get(ref.environment).services, scope.session.id));
    } else await discardSandboxReview(scope.stateDir, receipt.changeSetId);
    sendWriteResult(res, 200, "Saved.");
  } catch (error) {
    if (res.destroyed) return;
    const status = error instanceof ConversationFileError ? error.statusCode : 409;
    const message = status === 403 ? "Reopen this conversation to refresh the file action." : status === 404
      ? "This file is unavailable in this conversation." : "The file or its saved change has changed. Refresh and check it again.";
    if (post) sendWriteResult(res, status, message);
    else sendJson(res, status, {ok: false, error: "sandbox_file_unavailable", message});
  } finally { res.off("close", abort); }
}
