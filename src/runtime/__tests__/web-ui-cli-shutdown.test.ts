import { afterEach, expect, test, vi } from "vitest";
import { runAbotCli } from "../../cli/abot.js";

const handles = vi.hoisted(() => ({
  activate: vi.fn(async () => ({ status: "ready" })),
  closeGateway: vi.fn(async () => {}),
  closeWeb: vi.fn(async () => {}),
  startWeb: vi.fn(),
  ready: vi.fn(async () => "http://127.0.0.1:5177/"),
}));
vi.mock("../../web-ui/runtime-setup-gateway.js", () => ({
  RuntimeSetupGateway: class {
    activate = handles.activate;
    close = handles.closeGateway;
  },
}));
vi.mock("../../web-ui/server.js", () => ({
  startWebUiServer: (...args: unknown[]) => {
    handles.startWeb(...args);
    return { close: handles.closeWeb, ready: handles.ready };
  },
}));
vi.mock("../../shared/load-dotenv.js", () => ({ loadDotEnvFile: vi.fn() }));
const prior = {
  SIGINT: new Set(process.listeners("SIGINT")),
  SIGTERM: new Set(process.listeners("SIGTERM")),
};

afterEach(() => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    for (const listener of process.listeners(signal)) {
      if (!prior[signal].has(listener))
        process.removeListener(signal, listener);
    }
  }
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

test("the CLI shutdown handler closes the gateway even when Web UI close rejects", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const failure = new Error("web_close_failed");
  handles.closeWeb.mockRejectedValueOnce(failure);
  const running = runAbotCli(["start"]);
  const result = running.catch((error) => error);
  await vi.waitFor(() => expect(handles.startWeb).toHaveBeenCalledOnce());
  expect(handles.startWeb).toHaveBeenCalledWith(expect.objectContaining({sandboxMaintenanceOnStart:true}));
  const shutdown = process
    .listeners("SIGINT")
    .find((listener) => !prior.SIGINT.has(listener))!;
  shutdown("SIGINT");
  expect(await result).toBe(failure);
  expect(handles.closeGateway).toHaveBeenCalledOnce();
  expect(handles.closeWeb).toHaveBeenCalledOnce();
});

test("a failed Web UI bind closes both owners without advertising a different server", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = Object.assign(new Error("address in use"), { code: "EADDRINUSE" });
  handles.ready.mockRejectedValueOnce(error);
  await expect(runAbotCli(["start"])).rejects.toMatchObject({
    cause: error,
    message: expect.stringContaining("LLM_RUNTIME_WEB_PORT"),
  });
  expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/^Open /));
  expect(handles.closeWeb).toHaveBeenCalledOnce();
  expect(handles.closeGateway).toHaveBeenCalledOnce();
});

test("a different startup failure is preserved even if cleanup fails", async () => {
  const error = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
  handles.ready.mockRejectedValueOnce(error);
  handles.closeWeb.mockRejectedValueOnce(new Error("cleanup failed"));
  await expect(runAbotCli(["start"])).rejects.toBe(error);
  expect(diagnostic).toHaveBeenCalledWith("cleanup failed");
  expect(handles.closeGateway).toHaveBeenCalledOnce();
});
