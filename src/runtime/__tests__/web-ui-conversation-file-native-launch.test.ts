import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const io = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: io.spawn,
}));
import { launchMacConversationFile } from "../../web-ui/local-runtime/conversation-file-native-open.js";

afterEach(() => {
  io.spawn.mockReset();
  vi.useRealTimers();
});
function child() {
  const result = Object.assign(new EventEmitter(), { kill: vi.fn() });
  io.spawn.mockReturnValue(result);
  return result;
}

describe("fixed native Mac file launcher", () => {
  it("passes one absolute path as argv without a shell and waits for exit 0", async () => {
    const process = child();
    const path = "/test-documents/news $(touch nope); report.txt";
    const pending = launchMacConversationFile(path);
    expect(io.spawn).toHaveBeenCalledExactlyOnceWith("/usr/bin/open", [path], {
      shell: false,
      stdio: "ignore",
      windowsHide: true,
    });
    process.emit("exit", 0);
    await expect(pending).resolves.toBeUndefined();
    expect(process.kill).not.toHaveBeenCalled();
  });

  it.each(["error", "exit"])("sanitizes %s failure", async (event) => {
    const process = child();
    const pending = launchMacConversationFile("/private/report.txt");
    const failure = expect(pending).rejects.toMatchObject({
      code: "native_open_failed",
      statusCode: 502,
    });
    process.emit(
      event,
      event === "error" ? new Error("/private/report.txt") : 1,
    );
    await failure;
  });

  it("bounds a stuck handoff without opening any real app", async () => {
    vi.useFakeTimers();
    const process = child();
    const pending = launchMacConversationFile("/test-documents/news.txt");
    const failure = expect(pending).rejects.toMatchObject({
      code: "native_open_failed",
    });
    await vi.advanceTimersByTimeAsync(5000);
    await failure;
    expect(process.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  });

  it("rejects relative or option-like paths before dispatch", async () => {
    await expect(
      launchMacConversationFile("-a Calculator"),
    ).rejects.toMatchObject({ code: "native_open_failed" });
    expect(io.spawn).not.toHaveBeenCalled();
  });
});

describe("showing the containing folder", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it.each([
    {os:"darwin", label:"Show in Finder", file:"/a b/test.txt", app:"/usr/bin/open", args:["-R", "/a b/test.txt"]},
    {os:"win32", label:"Show in File Explorer", file:"C:\\a b\\test.txt", app:"C:\\Windows\\explorer.exe", args:['/select,"C:\\a b\\test.txt"']},
    {os:"linux", label:"Open containing folder", file:"/a b/test.txt", app:"/usr/bin/xdg-open", args:["/a b"]},
  ])("reveals in $os without launching the document", async ({os, label, file, app, args}) => {
    const {conversationRevealLabel, revealConversationFile} = await import("../../web-ui/local-runtime/conversation-file-reveal.js");
    vi.stubEnv("DISPLAY", ":1");
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.stubGlobal("process", {...process, platform:os});
    expect(conversationRevealLabel()).toBe(label);
    const manager = Object.assign(child(), {unref:vi.fn()});
    const pending = revealConversationFile(file);
    expect(io.spawn).toHaveBeenCalledExactlyOnceWith(app, args, {shell:false, stdio:"ignore", windowsHide:true, ...(os === "win32" ? {windowsVerbatimArguments:true} : {})});
    if (os === "darwin") manager.emit("close", 0); else manager.emit("spawn");
    await expect(pending).resolves.toBeUndefined();
  });
  it("hides native actions on a headless Linux runtime", async () => {
    const {conversationRevealLabel} = await import("../../web-ui/local-runtime/conversation-file-reveal.js");
    vi.stubEnv("DISPLAY", undefined); vi.stubEnv("WAYLAND_DISPLAY", undefined);
    expect(conversationRevealLabel("linux")).toBeUndefined();
    expect(io.spawn).not.toHaveBeenCalled();
  });
});
