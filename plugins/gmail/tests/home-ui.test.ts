import { afterEach, expect, test, vi } from "vitest";
import { createHomeWidgetsHarness } from "../../../src/runtime/__tests__/support/home-widgets-harness.js";
// @ts-expect-error Bundled browser entry point.
import { mountHome } from "../home-ui/feature.js";
// @ts-expect-error Bundled browser interaction.
import { createGmailWizard } from "../home-ui/wizard.js";
// @ts-expect-error Bundled browser transport.
import { createGmailTransport } from "../home-ui/transport.js";

const setupUrl = "https://console.cloud.google.com/auth/overview/personal?clientType=desktop&isAgent=true";
const connected = { available: true, connected: true, identity: "example", setupUrl, phase: "idle" };
const active = { active: true, visible: true, environment: "dev" };
const rows = [1, 2, 3, 4, 5, 6, 7].map(i => ({
  unread: i <= 4,
  id: "m" + i, threadId: "t" + i, sender: "Sender " + i, subject: "<b>Message " + i + "</b>", date: "2026-11-28",
}));
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach(fn => fn()));

function setup() {
  const harness = createHomeWidgetsHarness(1600);
  const api = {
    status: vi.fn().mockResolvedValue(connected), inbox: vi.fn().mockResolvedValue({ messages: rows, partial: true }),
    thread: vi.fn().mockImplementation(async (_identity, row) => ({ message: { ...row, body: "<script>Example</script>", truncated: true } })),
    connect: vi.fn(), cancel: vi.fn().mockResolvedValue({}), disconnect: vi.fn().mockResolvedValue({}),
  };
  const service = mountHome({ overview: harness.content, api });
  const panel = harness.content.querySelector(".gmail-home-tile")!;
  cleanup.push(() => service.update({ ...active, active: false }));
  return { ...harness, service, api, panel };
}

test("shows four unread rows, opens full width, and returns focus to the fourth or seventh source row", async () => {
  const { service, api, panel, documentRoot } = setup();
  service.update(active);
  await vi.waitFor(() => expect(panel.querySelectorAll("button.gmail-mail-row")).toHaveLength(4));
  expect(panel.querySelectorAll(".gmail-unread")).toHaveLength(4);
  expect(panel.textContent).toContain("4 unread");
  expect(panel.textContent).toContain("Google may omit some messages");
  const navigation = panel.querySelector(".gmail-list-action")!;
  expect(navigation.parentElement?.children.at(-1)).toBe(navigation);
  const link = panel.querySelector("a")!;
  expect(link.getAttribute("href")).toBe("https://mail.google.com/");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  panel.querySelector('[data-gmail-control="message:m4"]')!.dispatch("click");
  await vi.waitFor(() => expect(panel.textContent).toContain("<script>Example</script>"));
  expect(panel.className).toContain("home-account-expanded");
  expect(panel.querySelector("script")).toBeNull();
  expect(panel.textContent).toContain("shortened message");
  expect(api.thread).toHaveBeenCalledWith("example", rows[3], expect.any(AbortSignal));
  panel.querySelector("[data-gmail-back]")!.dispatch("click");
  expect(panel.textContent).toContain("3 unread");
  expect(documentRoot.activeElement?.dataset.gmailControl).toBe("message:m4");
  panel.querySelector('[data-gmail-control="more"]')!.dispatch("click");
  expect(panel.querySelectorAll("button.gmail-mail-row")).toHaveLength(7);
  panel.querySelector('[data-gmail-control="message:m7"]')!.dispatch("click");
  await vi.waitFor(() => expect(panel.textContent).toContain("<script>Example</script>"));
  panel.querySelector("[data-gmail-back]")!.dispatch("click");
  expect(panel.querySelectorAll("button.gmail-mail-row")).toHaveLength(7);
  expect(documentRoot.activeElement?.dataset.gmailControl).toBe("message:m7");
  panel.querySelector("[data-gmail-back]")!.dispatch("click");
  expect(panel.className).not.toContain("home-account-expanded");
  expect(documentRoot.activeElement?.dataset.gmailControl).toBe("more");
});

test.each([
  ["provider link", ".home-account-provider", false, false],
  ["open options summary", "summary", true, false],
  ["confirmation cancel", ".home-account-cancel", true, true],
  ["confirmation submit", ".home-account-danger", true, true],
] as const)("finishing a message read preserves the focused %s", async (_name, selector, open, confirming) => {
  const { service, api, panel, documentRoot } = setup();
  let finish!: (value: unknown) => void;
  api.thread.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  service.update(active);
  await vi.waitFor(() => expect(panel.querySelector(".gmail-mail-row")).not.toBeNull());
  panel.querySelector(".gmail-mail-row")!.dispatch("click");
  const options = panel.querySelector("details")!;
  options.open = open;
  if (confirming) options.querySelector(".home-account-menu-action")!.dispatch("click");
  const focused = panel.querySelector(selector)!;
  focused.focus();
  finish({ message: { ...rows[0], body: "Read completed" } });
  await vi.waitFor(() => expect(panel.textContent).toContain("Read completed"));
  expect(panel.querySelector(selector) === focused).toBe(true);
  expect(documentRoot.activeElement === focused).toBe(true);
  expect(panel.querySelector("details")!.open).toBe(open);
  expect(panel.querySelector(".home-account-confirm")!.hidden).toBe(!confirming);
  expect(api.disconnect).not.toHaveBeenCalled();
});

test("an open disconnect confirmation is discarded on account replacement and on deactivation", async () => {
  vi.useFakeTimers();
  try {
    const { service, api, panel } = setup();
    service.update(active);
    await vi.advanceTimersByTimeAsync(0);
    const previous = panel.querySelector("details")!;
    previous.open = true;
    previous.querySelector(".home-account-menu-action")!.dispatch("click");
    api.status.mockResolvedValue({ ...connected, identity: "replacement" });
    await vi.advanceTimersByTimeAsync(15_000);
    const replacement = panel.querySelector("details")!;
    expect(panel.contains(previous)).toBe(false);
    expect(replacement.open).toBe(false);
    expect(replacement.querySelector(".home-account-confirm")!.hidden).toBe(true);
    previous.querySelector(".home-account-danger")!.dispatch("click");
    replacement.open = true;
    replacement.querySelector(".home-account-menu-action")!.dispatch("click");
    service.update({ ...active, active: false });
    expect(panel.querySelector("details")).toBeNull();
    replacement.querySelector(".home-account-danger")!.dispatch("click");
    expect(api.disconnect).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

test("returning to Home restores inbox rows without retaining the open message body", async () => {
  const { service, api, panel } = setup();
  service.update(active);
  await vi.waitFor(() => expect(panel.querySelectorAll(".gmail-mail-row")).toHaveLength(4));
  panel.querySelector(".gmail-mail-row")!.dispatch("click");
  await vi.waitFor(() => expect(panel.textContent).toContain("<script>Example</script>"));
  service.update({ ...active, visible: false });
  service.update(active);
  await vi.waitFor(() => expect(panel.querySelectorAll(".gmail-mail-row")).toHaveLength(4));
  expect(panel.textContent).not.toContain("<script>Example</script>");
  expect(api.inbox).toHaveBeenCalledOnce();
  expect(api.thread).toHaveBeenCalledOnce();
});

test("a cancelled read cannot change the unread count, and a new account starts with its own state", async () => {
  const { service, api, panel } = setup();
  service.update(active);
  await vi.waitFor(() => expect(panel.textContent).toContain("4 unread"));
  let finish!: (value: unknown) => void;
  api.thread.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  panel.querySelector('[data-gmail-control="message:m1"]')!.dispatch("click");
  panel.querySelector("[data-gmail-back]")!.dispatch("click");
  finish({ message: {...rows[0], body:"Late body"} });
  await Promise.resolve();
  expect(panel.textContent).toContain("4 unread");
  expect(panel.textContent).not.toContain("Late body");
  panel.querySelector('[data-gmail-control="message:m1"]')!.dispatch("click");
  await vi.waitFor(() => expect(panel.textContent).toContain("<script>Example</script>"));
  panel.querySelector("[data-gmail-back]")!.dispatch("click");
  expect(panel.textContent).toContain("3 unread");
  api.status.mockResolvedValue({ ...connected, identity:"replacement" });
  service.update({ ...active, visible:false });
  service.update(active);
  await vi.waitFor(() => expect(panel.textContent).toContain("4 unread"));
});

test("clears mail on navigation and discards late reads for the previous environment", async () => {
  const { service, api, panel } = setup();
  let resolve!: (result: unknown) => void;
  api.inbox.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  service.update(active);
  await vi.waitFor(() => expect(api.inbox).toHaveBeenCalledOnce());
  api.status.mockResolvedValue({ available: true, connected: false, setupUrl, phase: "idle" });
  service.update({ ...active, environment: "another" });
  await vi.waitFor(() => expect(panel.querySelector(".home-account-connect")?.getAttribute("aria-label")).toBe("Connect Gmail"));
  expect(panel.querySelector(".home-account-connect")?.textContent).toBe("Connect");
  expect(panel.querySelector(".home-account-detail")?.textContent).toBe("Read-only access to your inbox.");
  expect(panel.querySelector("a")).toBeNull();
  resolve({ messages: rows, partial: false });
  await Promise.resolve();
  expect(panel.textContent).not.toContain("Sender");
  service.update({ ...active, active: false });
  expect(panel.hidden).toBe(true);
  expect(panel.textContent).toBe("");
});

test("opens setup directly before connection and shows confirmed omissions when the account connects", async () => {
  const { service, panel, api, documentRoot } = setup();
  api.status.mockResolvedValue({ available:true, connected:false, setupUrl, phase:"idle" });
  api.inbox.mockResolvedValue({ messages:rows, partial:true, omissions:{
    minimumCount:3, reasons:["SPAM","ENCRYPTED","<img src=x>","__proto__","SPAM"],
  } });
  service.update(active);
  await vi.waitFor(() => expect(panel.textContent).toContain("No inbox connected"));
  expect(panel.querySelector("a")).toBeNull();
  panel.querySelector(".home-account-connect")!.dispatch("click");
  const wizard = documentRoot.body.querySelector("dialog.gmail-setup")!;
  expect(wizard.open).toBe(true);
  expect(api.inbox).not.toHaveBeenCalled();
  wizard.querySelector("[data-close]")!.dispatch("click");
  api.status.mockResolvedValue(connected);
  service.update({ ...active, environment: "new" });
  await vi.waitFor(() => expect(panel.textContent).toContain(rows[2].subject));
  expect(panel.textContent).toContain("Google withheld at least 3 conversations. Google cited spam and encrypted mail.");
  expect(panel.textContent).not.toMatch(/__proto__|<img|Google may omit/);
});

test("a confirmed omission can explain an empty list without disclosing an unspecified reason or claiming an empty inbox", async () => {
  const { service, api, panel } = setup();
  api.inbox.mockResolvedValue({ messages: [], partial: true, omissions: { minimumCount: 1, reasons: [] } });
  service.update(active);
  const notice = "Google withheld at least 1 conversation.";
  await vi.waitFor(() => expect(panel.textContent).toContain(notice));
  expect(panel.textContent).not.toMatch(/Google cited|No recent|No messages on|Google may omit/);
  expect(panel.querySelector(".home-account-title")?.textContent).toBe("No messages to display");
  expect(panel.querySelector('[role="status"]')?.textContent).toContain(notice);
});

test("a failed automatic inbox refresh waits five minutes before retrying, and account changes discard stale omission metadata", async () => {
  vi.useFakeTimers();
  try {
    const { service, api, panel } = setup();
    const withheld = { messages: rows, partial: true, omissions: { minimumCount: 2, reasons: ["DATA_PROTECTION_POLICY"] } };
    api.inbox.mockResolvedValueOnce(withheld).mockRejectedValueOnce(new Error("Gmail unavailable"))
      .mockResolvedValueOnce(withheld).mockResolvedValue({ messages: [], partial: false });
    service.update(active);
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.textContent).toContain("data protection policy");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(panel.textContent).toContain("Gmail unavailable");
    expect(panel.textContent).toContain(rows[0].subject);
    await vi.advanceTimersByTimeAsync(299_999);
    expect(api.inbox).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(panel.textContent).toContain("withheld");
    api.status.mockResolvedValue({ ...connected, identity: "replacement" });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(panel.textContent).toContain("No recent messages");
    expect(panel.textContent).not.toMatch(/withheld|data protection policy/);
  } finally { vi.useRealTimers(); }
});

test("wizard accepts the Desktop JSON, uses the Google consent link, and cancels its own attempt only", async () => {
  const { documentRoot } = createHomeWidgetsHarness(1600);
  const api = {
    connect: vi.fn().mockResolvedValue({ attemptId: "current", authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=test" }),
    status: vi.fn().mockResolvedValue({ phase: "pending" }), cancel: vi.fn().mockResolvedValue({}),
  };
  const wizard = createGmailWizard({ doc: documentRoot, api, onConnected: vi.fn() });
  cleanup.push(wizard.close);
  wizard.open(setupUrl);
  const dialog = documentRoot.body.querySelector("dialog")!;
  dialog.querySelector("[data-file-step]")!.dispatch("click");
  const input = dialog.querySelector("[data-file]")!;
  const next = dialog.querySelector("[data-continue]")!;
  const choose = (payload: unknown) => {
    Object.assign(input, { files: [new File([JSON.stringify(payload)], "client.json")] });
    input.dispatch("change");
  };
  choose({ web: { client_id: "web" } });
  await vi.waitFor(() => expect(dialog.querySelector("[data-error]")?.textContent).toContain("Desktop app"));
  expect(next.disabled).toBe(true);
  const installed = { client_id: "example.apps.googleusercontent.com", client_secret: "test" };
  choose({ installed, ignored: "field" });
  await vi.waitFor(() => expect(next.disabled).toBe(false));
  next.dispatch("click");
  await vi.waitFor(() => expect(api.status).toHaveBeenCalledWith(undefined, "current"));
  expect(api.connect).toHaveBeenCalledWith({ installed });
  dialog.querySelector("[data-close]")!.dispatch("click");
  expect(api.cancel).toHaveBeenCalledWith("current");
});

test("client file transport rejects cross-origin API configuration", async () => {
  const fetchImpl = vi.fn();
  const api = createGmailTransport(() => "https://elsewhere.example/web-api", { origin: "http://localhost:8080" }, fetchImpl);
  await expect(api.connect({})).rejects.toThrow("computer running ABot");
  expect(fetchImpl).not.toHaveBeenCalled();
});

test("only the scoped OAuth cancellation can outlive the page", async () => {
  const fetchImpl = vi.fn(async (_url: URL, _options: RequestInit) => Response.json({ ok: true }));
  const origin = "http://localhost:8080";
  const api = createGmailTransport(() => "/web-api", { origin }, fetchImpl);
  await api.connect({ installed: { client_id: "example.apps.googleusercontent.com" } });
  await api.cancel("pending-attempt");
  await api.disconnect("connected-account");

  const requests = fetchImpl.mock.calls.map(([url, request]) => ({
    path: url.pathname, keepalive: request.keepalive, body: JSON.parse(String(request.body)),
  }));
  expect(requests[1]).toEqual({
    path: "/web-api/runtime/gmail/cancel", keepalive: true, body: { attemptId: "pending-attempt" },
  });
  expect(requests.filter(request => request.keepalive)).toHaveLength(1);
});

test("a disabled plugin and an off-Home workspace do not expose a mailbox", async () => {
  const { service, api, panel } = setup();
  service.update({ ...active, active: false });
  expect(api.status).not.toHaveBeenCalled();
  api.status.mockResolvedValue({ available: false, connected: false, phase: "idle" });
  service.update(active);
  await vi.waitFor(() => expect(api.status).toHaveBeenCalledOnce());
  expect(panel.hidden).toBe(true);
  expect(panel.textContent).toBe("");
  expect(api.inbox).not.toHaveBeenCalled();
});

test("leaving setup before Google opens cancels the late receipt without opening the authorization link", async () => {
  const { documentRoot } = createHomeWidgetsHarness(1600);
  let finish!: (receipt: unknown) => void;
  const api = { connect: vi.fn(() => new Promise(done => { finish = done; })), status: vi.fn(), cancel: vi.fn().mockResolvedValue({}) };
  const wizard = createGmailWizard({ doc: documentRoot, api, onConnected: vi.fn() });
  wizard.open(setupUrl);
  const dialog = documentRoot.body.querySelector("dialog")!;
  dialog.querySelector("[data-file-step]")!.dispatch("click");
  const input = dialog.querySelector("[data-file]")!;
  const next = dialog.querySelector("[data-continue]")!;
  Object.assign(input, { files: [new File(['{"installed":{"client_id":"local.apps.googleusercontent.com"}}'], "client.json")] });
  input.dispatch("change");
  await vi.waitFor(() => expect(next.disabled).toBe(false));
  next.dispatch("click");
  wizard.close();
  finish({ authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth", attemptId: "late" });
  await vi.waitFor(() => expect(api.cancel).toHaveBeenCalledWith("late"));
  expect(api.status).not.toHaveBeenCalled();
});

test("reviewing inbox or message access preserves the source list and marks only a successful read", async () => {
  const { service, api, panel } = setup();
  const approval = { reference: "home:fixture", tool: "gmail_search", target: "in:inbox", scopes: ["Allow once", "Always allow this owner"] };
  api.inbox.mockResolvedValueOnce({ approval });
  service.update(active);
  await vi.waitFor(() => expect(panel.textContent).toContain("Gmail access requested"));
  panel.querySelector('[data-gmail-control="more"]')!.dispatch("click");
  expect(panel.textContent).toContain(approval.reference);
  expect(panel.textContent).toContain("Always allow this owner");
  panel.querySelector('[data-gmail-control="Check approval"]')!.dispatch("click");
  await vi.waitFor(() => expect(panel.querySelectorAll(".gmail-mail-row")).toHaveLength(7));
  api.thread.mockResolvedValueOnce({ message: { approval: { ...approval, tool: "gmail_read_thread", target: "t1" } } });
  panel.querySelector(".gmail-mail-row")!.dispatch("click");
  await vi.waitFor(() => expect(panel.textContent).toContain("gmail_read_thread"));
  panel.querySelector('[data-gmail-control="Check approval"]')!.dispatch("click");
  await vi.waitFor(() => expect(panel.textContent).toContain("<script>Example</script>"));
  expect(api.thread).toHaveBeenCalledTimes(2);
  panel.querySelector("[data-gmail-back]")!.dispatch("click");
  expect(panel.textContent).toContain("3 unread");
});
