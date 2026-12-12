import { beforeEach, afterEach, expect, test, vi } from "vitest";
// @ts-expect-error Browser composition has no declaration.
import { createConversationFilesFeature } from "../../web-ui/app/controllers/conversation-files-feature.js";
// @ts-expect-error Browser view has no declaration.
import { createConversationView } from "../../web-ui/app/components/conversation-view.js";
import { createSandboxFileRequests, type ConversationSandboxFile, type ConversationSandboxFileClient } from "../../web-ui/app/services/runtime-web-client/sandbox-files.js";
import { createRuntimeWebClient } from "../../web-ui/app/services/runtime-web-client.js";
import { projectToolActivityEvent } from "../../web-ui/app/lib/tool-activity-event.js";
// @ts-expect-error Browser helper has no declaration.
import { canRestoreSparkAddress, sparkChatUrl } from "../../web-ui/app/lib/spark-chat-address.js";
import { ContextElement } from "./support/composer-context-window-dom.js";

type Item = Record<string, unknown>;
class Node extends ContextElement {
  scrollTop = 0;
  open = false;
  contentDocument?: object;
  name = "";
  target = "";
  href = "";
  rel = "";
  title = "";
  value = "";
  readOnly = false;
  click() { this.dispatch("click"); }
  set innerHTML(value: string) { this.textContent = value; }
  get innerHTML() { return this.textContent; }
}
function nodes(root: ContextElement, css: string): Node[] {
  return root.children.flatMap(child => [...(child.matches(css) ? [child as Node] : []), ...nodes(child, css)]);
}
function expandFiles(card: Node) {
  const [toggle] = nodes(card, ".answer-files-toggle");
  if (toggle.getAttribute("aria-expanded") === "false") toggle.dispatch("click");
}
function fileButton(card: Node, basename: string) {
  const button = nodes(card, "button").find(node => node.textContent === basename);
  expect(button).toBeDefined();
  return button!;
}
const answer = (requestId: string, id: string, extra: Item = {}) => ({role:"assistant", text:"Final answer", id, requestId, ...extra});
function result(requestId: string, executionId: string, eventSequence: number, meta: Item) {
  return {type:"event", name:"tool.completed", requestId, executionId, eventSequence,
    tool: meta.fileOutput ? "create_text" : "exec", ok:true, meta};
}
const output = {version:1, location:"workspace", rootId:"sha256:" + "a".repeat(64),
  relativePath:"edit.txt", logicalPath:"workspace/edit.txt", operation:"created"};
const sandbox: ConversationSandboxFile = {executionId:"sandbox", path:"report.txt", operation:"created", state:"pending",
  previewUrl:"preview", downloadUrl:"download", applyUrl:"apply", applyToken:"apply-token",
  patchUrl:"patch", discardUrl:"discard", discardToken:"discard-token"};
const tick = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };
type FixtureOptions = {recoveryUrl?: (scope: {environmentId:string; sessionId:string; requestId:string}) => string; windowsWebView?: boolean; reveal?: boolean};
function fixture({recoveryUrl, windowsWebView = false, reveal = false}: FixtureOptions = {}) {
  const scope = {environmentId:"dev", sessionId:"session"};
  const doc = {createElement:(name:string) => new Node(name), body:new Node("body"),
    defaultView: {location:{href:"http://localhost:5177/home"}, chrome:windowsWebView ? {webview:{}} : undefined},
    querySelector:(selector:string) => reveal ? {content:selector.includes("abot-file-reveal") ? "Show in Finder" : "shell"} : null};
  const messagesList = doc.createElement("main");
  const messages: Item[] = [];
  const events: Item[] = [];
  const list = vi.fn<ConversationSandboxFileClient["listSandboxFiles"]>(async () => [sandbox]);
  const read = vi.fn<ConversationSandboxFileClient["readSandboxFile"]>(async () => ({content:"<sample>"}));
  const download = vi.fn<ConversationSandboxFileClient["downloadSandboxFile"]>();
  const open = vi.fn();
  const feature = createConversationFilesFeature({documentRoot:doc, getScope:() => scope, recoveryUrl,
    filePreview:{open}, client:{supportsConversationFiles:() => true, conversationFileUrl:() => "/chat/files?download=1",
      listSandboxFiles:list, readSandboxFile:read, downloadSandboxFile:download}});
  const view = createConversationView({dom:{messagesList,jumpToLatestButton:doc.createElement("button")},
    files:feature, documentRoot:doc, viewport:{}, getMessages:() => messages, getActivityForMessage:() => ({events}),
    copyText:vi.fn(), notify:vi.fn(), getPendingApprovals:() => [], showContextWindow:false, showReasoning:false,
    scrollBehavior:{afterRender() {}}});
  const card = () => nodes(messagesList,".answer-files").filter(node => !node.hidden)[0];
  return {scope, doc, messagesList, messages, events, list, read, download, open, view, card};
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

test("the final answer owns a single receipt-driven file card after its text on render and replay", async () => {
  const f = fixture();
  f.messages.push(answer("r", "old"), answer("r","progress",{kind:"tool_approval_request"}), answer("r","final"));
  f.events.push(result("r","write",1,{fileOutput:output}),result("r","sandbox",2,{commandSandbox:true}));
  f.view.render(); await tick();
  const card = f.card()!;
  const row = nodes(f.messagesList, ".message-row").find(node => node.dataset.messageId === "final")!;
  expect(row.contains(card)).toBe(true);
  expect(row.textContent.indexOf("Files changed")).toBeGreaterThan(row.textContent.indexOf("Final answer"));
  expandFiles(card);
  expect(card.textContent).toContain("edit.txt");
  expect(card.textContent).toContain("report.txt");
  expect(card.textContent).toContain("Pending project change");
  expect(nodes(card,".answer-file-row")).toHaveLength(2);
  fileButton(card, "edit.txt").dispatch("click");
  expect(f.open.mock.calls[0]?.[0]).toMatchObject({requestId:"r",executionId:"write"});
  fileButton(card, "report.txt").dispatch("click"); await tick();
  expect(nodes(card,"pre")[0]?.textContent).toBe("<sample>");
  expect(fileButton(card, "report.txt").getAttribute("aria-expanded")).toBe("true");
  expect(nodes(card, ".answer-files-details")[0].hidden).toBe(false);
  f.view.render(); expect(f.card()).toBe(card);
  expect(f.list).toHaveBeenCalledTimes(1);
  f.messages.push(answer("next","another"));
  f.view.render();
  expect(nodes(f.messagesList,".answer-files").filter(n=>!n.hidden)).toEqual([card]);
  expect(f.list).toHaveBeenCalledTimes(1);
  f.events.push({type:"failed",requestId:"r",eventSequence:4});
  f.view.render();
  expect(f.card()).toBe(card);
});

test("a compact receipt summary expands by folder and keeps same-named files bound to their own roots", () => {
  const f = fixture({reveal:true});
  f.messages.push(answer("r", "final"), answer("other", "another"));
  const files = [
    ...Array.from({length:14}, (_, index) => ({rootId:output.rootId, path:"assets/item-" + index + ".txt"})),
    {rootId:output.rootId, path:"archive/item-0.txt"},
    {rootId:"sha256:" + "b".repeat(64), path:"assets/item-0.txt"},
  ];
  files.forEach(({rootId, path}, index) => {
    f.events.push(result("r", "write-" + index, index + 1, {fileOutput:{
      ...output, rootId, relativePath:path, logicalPath:"workspace/" + path,
    }}));
  });
  f.events.push(result("other", "solo", 1, {fileOutput:output}));
  f.view.render();
  const [card, other] = nodes(f.messagesList, ".answer-files").filter(node => !node.hidden);
  const summary = () => nodes(card, ".answer-files-summary")[0];
  const details = () => nodes(card, ".answer-files-details")[0];
  const toggle = () => nodes(card, ".answer-files-toggle")[0];
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(details().hidden).toBe(true);
  expect(summary().hidden).toBe(false);
  expect(summary().textContent).toContain("item-0.txt");
  expect(summary().textContent).toContain("item-1.txt");
  expect(summary().textContent).not.toContain("item-2.txt");
  expect(summary().textContent).toContain("+14");
  expandFiles(card);
  expect(toggle().textContent).toContain("Collapse");
  expect(details().hidden).toBe(false);
  expect(summary().hidden).toBe(true);
  const groups = nodes(details(), ".answer-file-group");
  expect(groups.map(group => nodes(group, ".answer-file-row").length).sort((a, b) => a - b)).toEqual([1, 1, 14]);
  for (const group of groups) {
    const [header] = nodes(group, ".answer-file-group-header");
    expect(nodes(header, "form").map(form => form.textContent)).toEqual(["Show in Finder"]);
    expect(nodes(group, "form")).toHaveLength(1);
    fileButton(group, "item-0.txt").dispatch("click");
  }
  expect(f.open.mock.calls.map(([ref]) => ref.executionId).sort()).toEqual(["write-0", "write-14", "write-15"]);
  expect(details().textContent).not.toContain("Created · Saved");
  expect(nodes(other, ".answer-files-details")[0].hidden).toBe(true);
  toggle().dispatch("click");
  expect(toggle().textContent).toContain("Expand");
  expect(details().hidden).toBe(true);
});

test("scope changes discard pending reads; unrelated, streaming and approval answers show no card", async () => {
  const f = fixture();
  f.messages.push(answer("plain","a"),answer("r","waiting",{kind:"tool_approval_request"}),answer("r","stream",{streaming:true}));
  f.events.push(result("r","sandbox",1,{commandSandbox:true}));
  f.view.render(); expect(f.list).not.toHaveBeenCalled();
  let resolve!: (v: typeof sandbox[]) => void;
  f.list.mockImplementationOnce(() => new Promise(done => {resolve=done;}));
  f.messages.splice(1,2,answer("r","final"));
  f.view.render();
  expect(f.list).toHaveBeenCalledTimes(1);
  f.scope.sessionId = "another";
  f.messages.splice(0,2,answer("other","different"));
  f.events.length = 0;
  f.view.render(); resolve([sandbox]); await tick();
  expect(f.card()).toBeUndefined();
  expect(f.messagesList.textContent).not.toContain("report.txt");
});

test("returning to chat refreshes the mounted card without replacing the answer or accepting a paused read", async () => {
  const f = fixture();
  let finishOldRead!: (files: ConversationSandboxFile[]) => void;
  f.list.mockImplementationOnce(() => new Promise(resolve => { finishOldRead = resolve; }));
  f.messages.push(answer("r", "final"));
  f.events.push(result("r", "write", 1, {fileOutput:output}), result("r", "sandbox", 2, {commandSandbox:true}));
  f.view.render();
  const row = nodes(f.messagesList, ".message-row")[0], card = f.card();
  expect(row.contains(card)).toBe(true);
  const signal = f.list.mock.calls[0][1]!;

  f.view.setWorkspace("home");
  expect(signal.aborted).toBe(true);
  expect(f.card()).toBeUndefined();
  f.view.setWorkspace("chat");
  await tick();
  finishOldRead([{...sandbox, path:"stale.txt"}]);
  await tick();

  expect(nodes(f.messagesList, ".message-row")[0]).toBe(row);
  expect(f.card()).toBe(card);
  expect(card.textContent).toContain("report.txt");
  expect(card.textContent).not.toContain("stale.txt");
  expect(f.list).toHaveBeenCalledTimes(2);
  expect(f.list.mock.calls[1][1]?.aborted).toBe(false);
});

test("a file receipt first rendered on Home waits for chat before loading its files", async () => {
  const f = fixture();
  f.view.setWorkspace("home");
  f.messages.push(answer("r", "final"));
  f.events.push(result("r", "sandbox", 1, {commandSandbox:true}));
  f.view.render(); await tick();
  const row = nodes(f.messagesList, ".message-row")[0];
  expect(f.card()).toBeUndefined();
  expect(f.list).not.toHaveBeenCalled();
  expect(f.read).not.toHaveBeenCalled();

  f.view.setWorkspace("chat");
  await tick();
  expect(nodes(f.messagesList, ".message-row")[0]).toBe(row);
  expect(row.contains(f.card())).toBe(true);
  expect(f.card().textContent).toContain("report.txt");
  expect(f.list).toHaveBeenCalledExactlyOnceWith({...f.scope, requestId:"r"}, expect.any(AbortSignal));
});

test.each([{environmentId:"prod"}, {sessionId:"next-chat"}])("a scope change on Home cannot rebind the old file card on return (%o)", async change => {
  const f = fixture();
  f.messages.push(answer("r", "final"));
  f.events.push(result("r", "sandbox", 1, {commandSandbox:true}));
  f.view.render(); await tick();
  expandFiles(f.card());
  const oldPreview = fileButton(f.card(), "report.txt");
  f.view.setWorkspace("home");
  Object.assign(f.scope, change);
  f.view.setWorkspace("chat");
  await tick();
  oldPreview.dispatch("click");
  expect(f.read).not.toHaveBeenCalled();
  expect(f.list).toHaveBeenCalledTimes(1);
  expect(f.card()).toBeUndefined();

  f.messages.splice(0, 1, answer("next", "new-answer"));
  f.events.splice(0, 1, result("next", "sandbox", 1, {commandSandbox:true}));
  f.view.render(); await tick();
  expect(f.list).toHaveBeenCalledTimes(2);
  expect(f.list).toHaveBeenLastCalledWith({...f.scope, requestId:"next"}, expect.any(AbortSignal));
  expect(f.card().textContent).toContain("report.txt");
});

test("late normalized terminal receipts refresh the current request and empty sandbox reads stay hidden", async () => {
  const f = fixture();
  f.messages.push(answer("r","a"));
  f.view.render(); expect(f.list).not.toHaveBeenCalled();
  f.list.mockResolvedValueOnce([]);
  f.events.push({type:"event", requestId:"r", eventName:"tool.completed", eventSequence:1,
    toolActivity:projectToolActivityEvent(result("r","read",1,{commandSandbox:true}))});
  f.view.render(); await tick();
  expect(f.card()).toBeUndefined();
  f.events.push(result("r","second",2,{sandboxRequired:true}));
  f.view.render(); await tick();
  expect(f.card()?.textContent).toContain("report.txt");
  f.view.setWorkspace("home");
  f.view.setWorkspace("chat"); await tick();
  expect(f.list).toHaveBeenCalledTimes(3);
});

test("expired previews offer refresh; Apply posts only on user form submission and reads back status", async () => {
  const f = fixture();
  f.messages.push(answer("r","a"));
  f.events.push(result("r","sandbox",1,{commandSandbox:true}));
  f.view.render(); await tick();
  f.read.mockRejectedValueOnce(new Error("expired"));
  expandFiles(f.card());
  fileButton(f.card(), "report.txt").dispatch("click"); await tick();
  expect(f.card().textContent).toContain("Preview unavailable");
  nodes(f.card(),"button").find(n => n.textContent === "Refresh files")!.dispatch("click"); await tick();
  expandFiles(f.card());
  const form = nodes(f.card(),"form").find(n=>n.textContent.includes("Apply to project"))!;
  expect(nodes(f.doc.body, "iframe")).toHaveLength(0);
  form.dispatch("submit");
  const frame = nodes(f.doc.body,"iframe")[0];
  expect(form.target).toBe(frame.name);
  expect(nodes(form,"input")[0].name).toBe("confirmation");
  f.list.mockResolvedValueOnce([{...sandbox, state:"applied", applyUrl:"", applyToken:""}]);
  frame.contentDocument={URL:"http://localhost/web-api/chat/sandbox-files",querySelector:()=>({content:"ok"})};
  frame.dispatch("load"); await tick();
  expect(f.card().textContent).toContain("report.txt applied to the project.");
  expect(nodes(f.doc.body, "iframe")).toHaveLength(0);
  expect(f.card().textContent).not.toContain("Apply to project");
});

test("the web client validates scoped same-origin action URLs and sends the local shell header", async () => {
  const scope={environmentId:"dev",sessionId:"session",requestId:"r"};
  const path="/web-api/chat/sandbox-files?environment=dev&sessionId=session&requestId=r";
  vi.stubGlobal("document",{querySelector:()=>({content:"shell"})});
  const request = vi.fn(async () => ({files:[{path:"report.txt",executionId:"one",state:"temporary",operation:"created",previewUrl:path}]}));
  const client = createSandboxFileRequests({requestApi:request,resolveApiPath:p=>"/web-api"+p,origin:"http://localhost:4444",fetchImpl:vi.fn()});
  await expect(client.listSandboxFiles(scope)).resolves.toHaveLength(1);
  expect(request).toHaveBeenCalledWith(path.slice(8),expect.objectContaining({headers:{"x-abot-review-shell":"shell"}}));
  for (const url of ["https://outside.invalid"+path,path.replace("requestId=r","requestId=other"),"/another?x=1"]) {
    await expect(client.readSandboxFile(scope,url)).rejects.toThrow(/Invalid file/);
  }
  expect(request).toHaveBeenCalledTimes(1);
});

test("a session file offers the native folder action after the reply; only submitting the form requests it", async () => {
  const f = fixture();
  const file: ConversationSandboxFile = {...sandbox, state:"temporary", revealUrl:"reveal", revealToken:"once", revealLabel:"Show in Finder",
    applyUrl:"", applyToken:""};
  f.list.mockResolvedValue([file]);
  f.messages.push(answer("r", "final"));
  f.events.push(result("r", "sandbox", 1, {commandSandbox:true}));
  f.view.render(); await tick();
  expandFiles(f.card());
  const form = nodes(f.card(), "form").find(n=>n.textContent === "Show copy in Finder")!;
  expect(form).toBeDefined();
  expect(nodes(f.doc.body, "iframe")).toHaveLength(0);
  expect(nodes(form, "input")[0].name).toBe("confirmation");
  form.dispatch("submit");
  const frame = nodes(f.doc.body, "iframe")[0];
  expect(frame.name).toBe(form.target);
  frame.contentDocument = {URL:"http://localhost/web-api/chat/sandbox-files", querySelector:()=>({content:"ok"})};
  frame.dispatch("load"); await tick();
  expect(f.card().textContent).toContain("Folder requested.");
  expect(f.card().textContent).toContain("Session file");
  expect(nodes(f.doc.body, "iframe")).toHaveLength(0);
});

const shellError = Object.assign(new Error("Reconnect"), {code:"sandbox_file_shell_refresh_required"});
test("the real client propagates the local shell error for list and download when the document has no shell", async () => {
  vi.stubGlobal("document", {querySelector:() => null});
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({error:shellError.code}, {status:403}));
  const client = createRuntimeWebClient({getConfig:() => ({backend:"runtime"}), getEnvironmentId:() => "dev",
    origin:"http://localhost:5177", fetchImpl});
  const scope = {environmentId:"dev", sessionId:"session", requestId:"r"};
  await expect(client.listSandboxFiles(scope)).rejects.toMatchObject({code:shellError.code});
  const file = "/web-api/chat/sandbox-files?environment=dev&sessionId=session&requestId=r&action=download";
  await expect(client.downloadSandboxFile(scope, file)).rejects.toMatchObject({code:shellError.code});
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  for (const [,options] of fetchImpl.mock.calls) expect(new Headers(options?.headers).has("x-abot-review-shell")).toBe(false);
});

function renderSandboxAnswer(f: ReturnType<typeof fixture>) {
  f.messages.push(answer("r", "final"));
  f.events.push(result("r", "sandbox", 1, {commandSandbox:true}));
  f.view.render();
}

test("an unconfirmed original is labeled separately from a pending write and cannot be applied again", async () => {
  const f = fixture();
  f.list.mockResolvedValue([{...sandbox, state: "unavailable", writeOutcomeUnconfirmed: true}]);
  renderSandboxAnswer(f); await tick();
  expandFiles(f.card());
  const [row] = nodes(f.card(), ".answer-file-row");
  expect(row.textContent).toContain("Save unconfirmed — check the original");
  expect(nodes(row, "form")).toHaveLength(0);
});

test("the protected row explains why Apply is unavailable and downloads the patch beside an actionable sibling", async () => {
  const f = fixture(), reason = "Cannot apply without changing file metadata or permissions";
  f.list.mockResolvedValue([
    {...sandbox, path: "protected.txt", state: "patch-only", downloadOnlyReason: reason},
    {...sandbox, path: "ordinary.txt"},
  ]);
  renderSandboxAnswer(f); await tick();
  expandFiles(f.card());
  const [protectedRow, ordinary] = nodes(f.card(), ".answer-file-row");
  expect(protectedRow.textContent).toContain("protected.txt");
  expect(protectedRow.textContent).toContain("Available for download · " + reason);
  expect(nodes(protectedRow, "form")).toHaveLength(0);
  expect(ordinary.textContent).toContain("ordinary.txt");
  expect(ordinary.textContent).not.toContain(reason);
  expect(nodes(ordinary, "form").map(form => form.textContent)).toEqual(["Apply to project"]);
  f.download.mockResolvedValue(new Blob(["test patch"]));
  const patch = fileButton(protectedRow, "Download patch");
  expect(patch.title).toContain("proposal");
  patch.dispatch("click"); await tick();
  expect(f.download.mock.calls[0]?.[1]).toBe("patch");
  expect(f.card().textContent).not.toContain("Download unavailable");
  vi.advanceTimersByTime(1000);
});

test("a stale shell offers a new tab for this chat, and a transient failure retries its list", async () => {
  const f = fixture();
  f.scope.sessionId = "chat & files";
  f.list.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(shellError);
  renderSandboxAnswer(f); await tick();
  expect(nodes(f.card(), "a")).toHaveLength(0);
  nodes(f.card(),"button").find(n => n.textContent === "Refresh files")!.dispatch("click"); await tick();
  const [link] = nodes(f.card(), "a");
  expect(link.href).toBe("/chat?environment=dev&session=chat+%26+files");
  expect(link.target).toBe("_blank");
  expect(link.rel).toContain("noopener");
  expect(nodes(f.card(),"button")).toHaveLength(0);
  expect(f.list).toHaveBeenCalledTimes(2);
});

test("Spark recovery in the Windows webview provides a selectable browser address without replacing its draft window", async () => {
  const f = fixture({recoveryUrl:sparkChatUrl, windowsWebView:true});
  f.scope.sessionId = "spark-companion";
  f.list.mockRejectedValueOnce(shellError);
  renderSandboxAnswer(f); await tick();
  expect(nodes(f.card(), "a")).toHaveLength(0);
  const [address] = nodes(f.card(), "input");
  expect(address.readOnly).toBe(true);
  expect(address.value).toBe("http://localhost:5177/home?environment=dev&spark=1");
  expect(canRestoreSparkAddress(new URL(address.value), f.scope.environmentId)).toBe(true);
  const select = vi.fn();
  Object.assign(address, {select}); address.dispatch("focus");
  expect(select).toHaveBeenCalledOnce();
  expect(f.list).toHaveBeenCalledOnce();
});

test.each(["Preview", "Download"])("%s authorization expiry retains filenames and removes expired actions", async action => {
  const f = fixture();
  f.read.mockRejectedValueOnce(shellError);
  f.download.mockRejectedValueOnce(shellError);
  renderSandboxAnswer(f); await tick();
  expandFiles(f.card());
  const original = action === "Preview" ? fileButton(f.card(), "report.txt") :
    nodes(f.card(), "button").find(button => /^Download\b/.test(button.getAttribute("aria-label") || button.textContent))!;
  original.dispatch("click"); await tick();
  expect(f.card().textContent).toContain("report.txt");
  expect(nodes(f.card(),"a")[0].href).toBe("/chat?environment=dev&session=session");
  expect(nodes(f.card(),"button")).toHaveLength(0);
  expect(nodes(f.card(),"form")).toHaveLength(0);
  original.dispatch("click"); await tick();
  expect(f.read.mock.calls.length + f.download.mock.calls.length).toBe(1);
  expect(f.list).toHaveBeenCalledOnce();
});

test("Finder reveals saved project originals and offers a copy only for temporary session files", async () => {
  const f = fixture({reveal:true});
  const states = ["temporary", "temporary", "pending", "patch-only", "applied", "applied"] as const;
  f.list.mockResolvedValueOnce(states.map((state, index) => ({...sandbox, path:index + "-" + state + ".txt", state,
    revealLabel:"Show in Finder", revealUrl:"reveal-" + index, revealToken:"token-" + index})));
  f.events.push(result("r","write",2,{fileOutput:output}));
  renderSandboxAnswer(f); await tick();
  expandFiles(f.card());
  const forms = nodes(f.card(),"form").filter(form => form.textContent.includes("Finder"));
  const copyForms = forms.filter(form => form.textContent === "Show copy in Finder");
  expect(forms.filter(form => form.textContent === "Show in Finder")).toHaveLength(2);
  expect(copyForms.map(form => nodes(form, "input")[0].value).sort()).toEqual(["token-0", "token-1"]);
  expect(copyForms.every(form => Boolean(form.title))).toBe(true);
  for (const row of nodes(f.card(), ".answer-file-row").filter(row => /pending\.txt|patch-only\.txt/u.test(row.textContent)))
    expect(nodes(row, "form").some(form => form.textContent.includes("Finder"))).toBe(false);
});
