import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { SessionRecord } from "../../sessions/types.js";
import { digest, type ReviewedFile } from "../../runtime/command-sandbox/review/contracts.js";
import { saveConversationFiles } from "../../runtime/command-sandbox/review/conversation-files.js";
import { reviewRoot, withSavedProposal } from "../../runtime/command-sandbox/review/persistence.js";
import { capturedIdentity } from "../../runtime/command-sandbox/workspace/contracts.js";
import { workspaceIgnoreContext } from "../../runtime/command-sandbox/workspace/git-inventory.js";
import { connectCompanionSandboxReviews } from "../../computer-access/companion/sandbox-review-client.js";
import { readConversationFile } from "./conversation-file-content.js";
import * as store from "../../runtime/command-sandbox/review/store.js";
import { handleConversationSandboxFiles } from "./conversation-sandbox-file-routes.js";
import type { SandboxFileRegistry } from "./conversation-sandbox-files.js";
import { conversationSandboxReceipts } from "./conversation-sandbox-receipts.js";
import { issueReviewShell } from "./sandbox-review-grants.js";
import { createFileOutputRootId } from "../../capabilities/file-output-presentation.js";

vi.mock("./conversation-sandbox-receipts.js", () => ({conversationSandboxReceipts: vi.fn()}));
vi.mock("./conversation-file-content.js", () => ({readConversationFile: vi.fn()}));
vi.mock("../../computer-access/companion/sandbox-review-client.js", () => ({connectCompanionSandboxReviews: vi.fn()}));
vi.mock("../../runtime/command-sandbox/review/store.js", () => ({
  readSandboxReview: vi.fn(), applySandboxReviewFile: vi.fn(), downloadSandboxPatch: vi.fn(), discardSandboxReview: vi.fn(),
}));
const origin = "http://localhost:8080";
const list = "/web-api/chat/sandbox-files?environment=dev&sessionId=chat&requestId=turn";
const id = "a".repeat(64);
const project = {id: "project", name: "Desktop", directory: "/desktop"};
const session = vi.fn<() => Promise<SessionRecord | null>>();
const launch = vi.fn(async (_path: string) => {});
let runtimeDir: string;
let temporaryDirectory: string | undefined;
async function temp() { return temporaryDirectory ??= await realpath(await mkdtemp(join(tmpdir(), "abot-reveal-test-"))); }
afterEach(async () => { if (temporaryDirectory) await rm(temporaryDirectory, {recursive: true, force: true}); temporaryDirectory = undefined; });
const read = vi.mocked(store.readSandboxReview);
const receipts = vi.mocked(conversationSandboxReceipts);
const registry = {environmentConfig: () => undefined, setupRequirement: () => null,
  get: () => ({services: {config: {paths: {runtimeDir, agentWorkDir: "/example"}}, sessions: {getSessionById: session}}})} as unknown as SandboxFileRegistry;
function recorded(generation: string, withProject = true) {
  return {id: "chat", ...(withProject ? {project} : {}), requests: [{requestId: "turn", sessionId: "chat", generation}]} as SessionRecord;
}
const file = {path: "demo.txt", before: null, after: "file content", executable: false, wasExecutable: false, status: "pending" as const, downloadOnly: undefined};
const review = {id, createdAt: "", exportOnly: false, pendingPatch: false, sourceRoot: "/desktop", projectId: "project", files: [file]};
type Options = {method?: string; data?: string; headers?: Record<string, string>; remote?: string};
function request(options: Options = {}) {
  const data = options.data ?? "";
  const headers = {host: "localhost:8080", origin, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty", "content-length": String(Buffer.byteLength(data)), ...options.headers};
  return Object.assign(Readable.from([Buffer.from(data)]), {method: options.method ?? "GET", headers, rawHeaders: ["Host", headers.host],
    socket: {remoteAddress: options.remote ?? "127.0.0.1", localAddress: "127.0.0.1", localPort: 8080}}) as unknown as IncomingMessage;
}
function appShell() { return issueReviewShell(request({headers: {"sec-fetch-mode": "navigate", "sec-fetch-dest": "document"}}), false)!; }
async function fetchFiles(path: string, options: Options = {}) {
  const req = request(options), res = Object.assign(new EventEmitter(), {
    statusCode: 200, body: "", headers: {} as Record<string,string>,
    setHeader(key: string, value: string) { this.headers[key] = value; },
    writeHead(code: number, headers: Record<string,string>) { this.statusCode = code; Object.assign(this.headers, headers); },
    end(value: string | Buffer) { this.body = value.toString(); },
  });
  await handleConversationSandboxFiles(req, res as unknown as ServerResponse, new URL(path, origin), registry,
    {defaultEnvironmentId: "dev", sandboxReveal: {launch, platform: "darwin", temporaryDirectory}});
  return res;
}
const shellRead = () => ({headers: {"x-abot-review-shell": appShell()}});
test("only a fresh local document restores file access after the tab's grant expires", async () => {
  const oldDocument = shellRead();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 9 * 60 * 60_000);
  try {
    for (const options of [oldDocument, {}]) {
      const response = await fetchFiles(list, options);
      expect(response.statusCode).toBe(403);
      expect(JSON.parse(response.body)).toMatchObject({error: "sandbox_file_shell_refresh_required"});
    }
    expect(session).not.toHaveBeenCalled();
    const fresh = await fetchFiles(list, shellRead());
    expect(fresh.statusCode).toBe(200);
    expect(JSON.parse(fresh.body).files).toEqual([expect.objectContaining({path: file.path})]);
    const remote = await fetchFiles(list, {...oldDocument, remote: "192.0.2.1"});
    expect(remote.statusCode).toBe(403);
    expect(JSON.parse(remote.body).error).toBe("sandbox_file_unavailable");
  } finally { clock.mockRestore(); }
});
function form(token: string): Options {
  return {method: "POST", data: "confirmation=" + token, headers: {"content-type": "application/x-www-form-urlencoded",
    "sec-fetch-user": "?1", "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe"}};
}
beforeEach(() => {
  vi.resetAllMocks();
  runtimeDir = "/demo";
  receipts.mockResolvedValue([{executionId: "execution", source: "local", changeSetId: id, temporary: false}]);
  read.mockResolvedValue(review);
  session.mockResolvedValue(recorded("gen1"));
});

test("an unconfirmed write has no apply action", async () => {
  read.mockResolvedValue({...review, files: [{...file, status: "applying"}]});
  const listing = await fetchFiles(list, shellRead());
  expect(listing.statusCode).toBe(200);
  const [row] = JSON.parse(listing.body).files;
  expect(row).toMatchObject({path: file.path, state: "unavailable", writeOutcomeUnconfirmed: true});
  expect(row).not.toHaveProperty("applyUrl");
  expect(row).not.toHaveProperty("applyToken");
});

test("a projectless session reads only reviews saved from its configured agent work folder", async () => {
  session.mockResolvedValue(recorded("gen1", false));
  read.mockResolvedValue({...review, sourceRoot: "/example", projectId: undefined});
  const listing = await fetchFiles(list, shellRead());
  expect(JSON.parse(listing.body).files).toEqual([expect.objectContaining({path: file.path, state: "pending"})]);
  expect(receipts).toHaveBeenLastCalledWith(expect.anything(), "turn", "/demo/command-sandbox", "/example");
  for (const foreign of [{sourceRoot: "/desktop", projectId: undefined}, {sourceRoot: "/example", projectId: "project"}]) {
    read.mockResolvedValue({...review, ...foreign});
    expect((await fetchFiles(list, shellRead())).statusCode).toBe(404);
  }
});

test("the card returns metadata, previews the recorded file and applies the selected immutable change once", async () => {
  const listing = await fetchFiles(list, shellRead());
  expect(listing.statusCode).toBe(200);
  expect(listing.body).not.toContain("file content");
  const [item] = JSON.parse(listing.body).files;
  expect(item).toMatchObject({path: "demo.txt", operation: "created", state: "pending"});
  expect(item.revealUrl).toBeUndefined();
  const preview = await fetchFiles(item.previewUrl, shellRead());
  expect(JSON.parse(preview.body)).toMatchObject({before: null, after: "file content"});
  expect((await fetchFiles(item.applyUrl, form(item.applyToken))).body).toContain('content="ok"');
  expect(store.applySandboxReviewFile).toHaveBeenCalledExactlyOnceWith("/demo/command-sandbox", id, 0, expect.any(Object));
  expect((await fetchFiles(item.applyUrl, form(item.applyToken))).statusCode).toBe(403);
  expect(store.applySandboxReviewFile).toHaveBeenCalledTimes(1);
});

test("temporary files belong to a session and can be downloaded without transferring to its host", async () => {
  session.mockResolvedValue(recorded("gen1", false));
  receipts.mockResolvedValue([{executionId: "execution", source: "local", changeSetId: id, temporary: true}]);
  read.mockResolvedValue({...review, projectId: undefined, exportOnly: true, sourceRoot: "", sessionKey: digest("sandbox-session\0chat")});
  const [item] = JSON.parse((await fetchFiles(list, shellRead())).body).files;
  expect(item).toMatchObject({state: "temporary", downloadUrl: expect.any(String)});
  expect(item.applyUrl).toBeUndefined();
  const result = await fetchFiles(item.downloadUrl, shellRead());
  expect(result.body).toBe("file content");
  expect(result.headers["content-disposition"]).toContain("attachment;");
  read.mockResolvedValue({...review, exportOnly: true, sourceRoot: "", sessionKey: digest("sandbox-session\0different")});
  expect((await fetchFiles(item.downloadUrl, shellRead())).statusCode).toBe(404);
  expect(store.applySandboxReviewFile).not.toHaveBeenCalled();
});

test("a new generation or another project invalidates old links; read and write require appropriate origin authority", async () => {
  const [item] = JSON.parse((await fetchFiles(list, shellRead())).body).files;
  for (const options of [{}, {headers: {"sec-fetch-site": "cross-site", "x-abot-review-shell": appShell()}},
    {remote: "192.0.2.1", ...shellRead()}]) expect((await fetchFiles(list, options)).statusCode).toBe(403);
  expect((await fetchFiles(list.replace("sessionId=chat","sessionId=other"), shellRead())).statusCode).toBe(404);
  expect((await fetchFiles(list.replace("requestId=turn","requestId=other"), shellRead())).statusCode).toBe(404);
  expect((await fetchFiles(list + "&path=arbitrary", shellRead())).statusCode).toBe(404);
  const noGesture = form(item.applyToken);
  delete noGesture.headers!["sec-fetch-user"];
  expect((await fetchFiles(item.applyUrl, noGesture)).statusCode).toBe(403);
  expect((await fetchFiles(item.discardUrl, form(item.applyToken))).statusCode).toBe(403);
  session.mockResolvedValue(recorded("gen2"));
  expect((await fetchFiles(item.applyUrl, form(item.applyToken))).statusCode).toBe(404);
  session.mockResolvedValue(recorded("gen1"));
  read.mockResolvedValue({...review, sourceRoot: "/different"});
  expect((await fetchFiles(item.previewUrl, shellRead())).statusCode).toBe(404);
  expect(store.applySandboxReviewFile).not.toHaveBeenCalled();
  expect(store.discardSandboxReview).not.toHaveBeenCalled();
});

test("an applied file opens only with its exact recorded bytes and root-bound file receipt", async () => {
  const fileOutput = {version: 1 as const, location: "agent_work" as const, operation: "created" as const,
    rootId: "sha256:" + "a".repeat(64), relativePath: "applied.txt", logicalPath: "applied.txt"};
  receipts.mockResolvedValue([{executionId: "execution", source: "local", temporary: false,
    files: [{path: "applied.txt", operation: "created", state: "applied", fileOutput, sha256: digest("text")}]}]);
  const [item] = JSON.parse((await fetchFiles(list, shellRead())).body).files;
  expect(item).toMatchObject({state: "applied", path: "applied.txt"});
  expect(item.applyUrl).toBeUndefined();
  const bytes = {file: {} as Awaited<ReturnType<typeof readConversationFile>>["file"], bytes: Buffer.from("text")};
  vi.mocked(readConversationFile).mockResolvedValue(bytes);
  expect((await fetchFiles(item.downloadUrl, shellRead())).body).toBe("text");
  vi.mocked(readConversationFile).mockResolvedValue({...bytes, bytes: Buffer.from("other contents")});
  expect((await fetchFiles(item.downloadUrl, shellRead())).statusCode).toBe(404);
});

test("an activated, one-use reveal form exports only the exact temporary file and reuses its copy", async () => {
  const root = await temp();
  session.mockResolvedValue(recorded("gen1", false));
  receipts.mockResolvedValue([{executionId: "execution", source: "local", changeSetId: id, temporary: true}]);
  const snapshot = {...review, projectId: undefined, exportOnly: true, sourceRoot: "", sessionKey: digest("sandbox-session\0chat")};
  read.mockResolvedValue(snapshot);
  const item = async () => JSON.parse((await fetchFiles(list, shellRead())).body).files[0];
  const first = await item();
  expect(first).toMatchObject({revealLabel: "Show in Finder", revealUrl: expect.any(String)});
  expect(await readdir(root)).toEqual([]);
  expect((await fetchFiles(first.revealUrl, shellRead())).statusCode).toBe(403);
  const noGesture = form(first.revealToken); delete noGesture.headers!["sec-fetch-user"];
  expect((await fetchFiles(first.revealUrl, noGesture)).statusCode).toBe(403);
  expect((await fetchFiles(first.revealUrl, form(first.discardToken))).statusCode).toBe(403);
  read.mockResolvedValue({...snapshot, files: [{...file, after: "a different version"}]});
  expect((await fetchFiles(first.revealUrl, form(first.revealToken))).statusCode).toBe(403);
  expect(launch).not.toHaveBeenCalled();
  read.mockResolvedValue(snapshot);
  const response = await fetchFiles(first.revealUrl, form(first.revealToken));
  expect(response.statusCode).toBe(200);
  const shown = launch.mock.calls[0][0];
  expect(response.body).not.toContain(shown);
  expect(basename(shown)).toBe("demo.txt");
  expect(await readFile(shown, "utf8")).toBe("file content");
  expect(await readdir(dirname(shown))).toEqual(["demo.txt"]);
  expect((await fetchFiles(first.revealUrl, form(first.revealToken))).statusCode).toBe(403);
  const next = await item();
  expect((await fetchFiles(next.revealUrl, form(next.revealToken))).statusCode).toBe(200);
  expect(launch.mock.calls[1]).toEqual([shown]);
  read.mockRejectedValue(Object.assign(new Error("discarded"), {code: "ENOENT"}));
  expect((await fetchFiles(next.revealUrl, form(next.revealToken))).statusCode).toBe(404);
  expect(launch).toHaveBeenCalledTimes(2);
});

async function bindLegacyProposal(directory: string, files: ReviewedFile[], automatic = false) {
  const stateDir = join(runtimeDir, "command-sandbox");
  const rootIdentity = capturedIdentity(await lstat(directory, {bigint: true}));
  const projectIdentity = {...project, directory, ...rootIdentity};
  // Older proposals retain the project root identity and the ignore rules, but no selectedProject field.
  const {stamp: ignoreFingerprint} = await workspaceIgnoreContext(directory, false);
  const changeSetId = await withSavedProposal(await reviewRoot(stateDir, true), {
    version: 1, nonce: "fixture", createdAt: new Date().toISOString(), sourceRoot: directory, rootIdentity, ignoreFingerprint, files,
    ...(automatic ? {automatic: true} : {}),
  }, async key => key);
  const fileReceiptId = await saveConversationFiles(stateDir, "chat", "turn", files,
    new Map(files.filter(f => f.before !== null).map(f => [f.path, f.before])), false, projectIdentity, changeSetId);
  const source = {...recorded("gen1"), project: {...project, directory}};
  source.requests![0].events = [{requestId: "turn", seqNo: 1, timestamp: new Date().toISOString(), type: "event",
    payload: {name: "tool.completed", sessionId: "chat", requestId: "turn", generation: "gen1", tool: "exec", executionId: "execution",
      meta: {sandboxFiles: {source: "local", temporary: false, changeSetId, fileReceiptId}}}}];
  session.mockResolvedValue(source);
  receipts.mockImplementation((await vi.importActual<typeof import("./conversation-sandbox-receipts.js")>("./conversation-sandbox-receipts.js")).conversationSandboxReceipts);
  const actualStore = await vi.importActual<typeof store>("../../runtime/command-sandbox/review/store.js");
  read.mockImplementation(actualStore.readSandboxReview);
  vi.mocked(store.applySandboxReviewFile).mockImplementation(actualStore.applySandboxReviewFile);
  vi.mocked(store.downloadSandboxPatch).mockImplementation(actualStore.downloadSandboxPatch);
  return {source, items: async () => JSON.parse((await fetchFiles(list, shellRead())).body).files};
}

test("a previously retained project change reveals the actual sibling files after applying them", async () => {
  runtimeDir = await temp();
  const directory = join(runtimeDir, "project");
  await mkdir(directory);
  const files = [
    {path: "App/page.html", after: "<title>שלום</title>\n", before: null, executable: false, parent: null, original: null},
    {path: "App/styles.css", after: "main { display: grid }\n", before: null, executable: false, parent: null, original: null},
  ];
  const {source, items} = await bindLegacyProposal(directory, files);
  const proposed = await items();
  expect(proposed).toHaveLength(2);
  expect(await readdir(directory)).toEqual([]);
  for (const item of proposed) {
    expect(item).toMatchObject({state: "pending", applyUrl: expect.any(String)});
    expect(item.revealUrl).toBeUndefined();
    expect((await fetchFiles(item.applyUrl, form(item.applyToken))).statusCode).toBe(200);
  }
  const applied = await items();
  expect(await readdir(join(directory, "App"))).toEqual(expect.arrayContaining(["page.html", "styles.css"]));
  for (const [index, item] of applied.entries()) {
    expect(item).toMatchObject({state: "applied", revealLabel: "Show in Finder"});
    expect((await fetchFiles(item.revealUrl, form(item.revealToken))).statusCode).toBe(200);
    const original = join(directory, files[index].path);
    expect(launch.mock.lastCall).toEqual([original]);
    expect(await readFile(original, "utf8")).toBe(files[index].after);
  }
  const [fresh] = await items();
  source.requests![0].events = [];
  expect((await fetchFiles(fresh.revealUrl, form(fresh.revealToken))).statusCode).toBe(404);
  expect(launch).toHaveBeenCalledTimes(2);
});

test.runIf(process.platform === "darwin")("a legacy proposal keeps an xattr-protected edit in the patch and offers Apply for its ordinary sibling", async () => {
  runtimeDir = await temp();
  const directory = join(runtimeDir, "project");
  await mkdir(directory);
  const protectedPath = join(directory, "protected.txt"), ordinaryPath = join(directory, "ordinary.txt");
  const attribute = "org.abot.review-fixture", value = "preserve-this-value";
  const before = "original\n", after = "edited\n";
  await Promise.all([writeFile(protectedPath, before), writeFile(ordinaryPath, before)]);
  execFileSync("/usr/bin/xattr", ["-w", attribute, value, protectedPath]);
  const parent = capturedIdentity(await lstat(directory, {bigint: true}));
  const files = await Promise.all([protectedPath, ordinaryPath].map(async path => ({
    path: basename(path), before, after, executable: false, parent,
    original: {...capturedIdentity(await lstat(path, {bigint: true})), sha256: digest(before)},
  })));
  const {items} = await bindLegacyProposal(directory, files, true);
  const [protectedRow, ordinaryRow] = await items();
  expect(protectedRow).toMatchObject({path: "protected.txt", state: "patch-only",
    downloadOnlyReason: expect.stringMatching(/metadata|attributes/i), patchUrl: expect.any(String)});
  expect(protectedRow.applyUrl).toBeUndefined();
  expect(protectedRow.applyToken).toBeUndefined();
  expect(ordinaryRow).toMatchObject({path: "ordinary.txt", state: "pending", applyUrl: expect.any(String)});
  expect(ordinaryRow.downloadOnlyReason).toBeUndefined();
  expect((await fetchFiles(ordinaryRow.applyUrl, form(ordinaryRow.applyToken))).statusCode).toBe(200);
  const [protectedAgain, applied] = await items();
  expect(applied.state).toBe("applied");
  const patch = await fetchFiles(protectedAgain.patchUrl, shellRead());
  expect(patch.statusCode).toBe(200);
  expect(patch.body).toContain("b/protected.txt");
  expect(patch.body).toContain("+edited");
  expect(patch.body).not.toContain("ordinary.txt");
  expect(await readFile(ordinaryPath, "utf8")).toBe(after);
  expect(await readFile(protectedPath, "utf8")).toBe(before);
  expect(execFileSync("/usr/bin/xattr", ["-p", attribute, protectedPath], {encoding: "utf8"}).trimEnd()).toBe(value);
});

test.each(["manifest", "applied review", "output receipt"])("reveals an applied %s only while the saved project file matches", async source => {
  const directory = await temp(), path = join(directory, "demo.txt"), boundProject = {...project, directory};
  await writeFile(path, "file content");
  const stat = await lstat(directory, {bigint: true});
  const projectIdentity = {...boundProject, device: String(stat.dev), inode: String(stat.ino), birthtimeNs: String(stat.birthtimeNs)};
  session.mockResolvedValue({...recorded("gen1"), project: boundProject});
  if (source === "applied review") {
    read.mockResolvedValue({...review, sourceRoot: directory, rootIdentity: projectIdentity, files: [{...file, status: "applied"}]});
  } else {
    const marker = "9".repeat(64);
    if (source === "output receipt") await writeFile(join(directory, ".abot-file-output-root"), "abot-file-output-root-v1\n" + marker + "\n");
    const fileOutput = source === "output receipt" ? {version: 1 as const, location: "agent_work" as const, operation: "created" as const,
      rootId: createFileOutputRootId("agent_work", directory, stat, marker), relativePath: "demo.txt", logicalPath: "demo.txt"} : undefined;
    receipts.mockResolvedValue([{executionId: "execution", source: "local", temporary: false,
      ...(fileOutput ? {} : {projectIdentity}), files: [{path: "demo.txt", operation: "created", state: "applied", sha256: digest("file content"), fileOutput}]}]);
  }
  const item = async () => JSON.parse((await fetchFiles(list, shellRead())).body).files[0];
  const first = await item();
  expect(first.revealLabel).toBe("Show in Finder");
  expect((await fetchFiles(first.revealUrl, form(first.revealToken))).statusCode).toBe(200);
  expect(launch).toHaveBeenCalledExactlyOnceWith(path);
  const second = await item();
  await writeFile(path, "edited by user");
  expect((await fetchFiles(second.revealUrl, form(second.revealToken))).statusCode).toBeGreaterThanOrEqual(400);
  expect(launch).toHaveBeenCalledOnce();
});

test("paired patches use the receipt's original peer even when the UI has switched computers", async () => {
  const hostId = "host", connectionId = "connection";
  receipts.mockResolvedValue([{executionId: "execution", source: "companion", temporary: false, changeSetId: id, hostId, connectionId}]);
  const [item] = JSON.parse((await fetchFiles(list, shellRead())).body).files;
  expect(item).toMatchObject({state: "patch-only"});
  expect(item.downloadOnlyReason).toBeUndefined();
  expect(item.previewUrl).toBeUndefined();
  expect(item.revealUrl).toBeUndefined();
  expect(item.applyUrl).toBeUndefined();
  expect(connectCompanionSandboxReviews).not.toHaveBeenCalled();
  vi.mocked(connectCompanionSandboxReviews).mockRejectedValue(new Error("companion_review_connection_changed"));
  expect((await fetchFiles(item.patchUrl, shellRead())).statusCode).toBe(409);
  expect(connectCompanionSandboxReviews).toHaveBeenCalledWith(expect.any(String), {hostId, connectionId});
  expect(read).not.toHaveBeenCalled();
});
