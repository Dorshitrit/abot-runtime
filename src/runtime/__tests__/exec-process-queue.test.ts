import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import type { PluginCommandSandbox, SandboxCommandResult } from "../../plugin-sdk/index.js";
import { createExecProcessManager } from "../../../plugins/exec/source/process-manager.js";
import { createExecOutputStore } from "../../../plugins/exec/source/output-store.js";
import { createExecOutputFixture, disposeExecOutputFixtures } from "./support/exec-output-fixture.js";

afterEach(disposeExecOutputFixtures);

async function heldProcesses() {
  const fixture = await createExecOutputFixture();
  const running = new Map<string, () => void>();
  const submitted: string[] = [];
  const start = vi.fn<PluginCommandSandbox["start"]>(async request => {
    const { command } = request;
    submitted.push(command);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let done!: (result: SandboxCommandResult) => void;
    const completion = new Promise<SandboxCommandResult>(resolve => { done = resolve; });
    const finish = () => {
      running.delete(command);
      stdout.end(command);
      stderr.end();
      done({ exitCode: 0 });
    };
    running.set(command, finish);
    return { stdout, stderr, completion, cancel: finish };
  });
  fixture.context.commandSandbox = { start };
  const manager = createExecProcessManager(createExecOutputStore({ stateDir: fixture.context.stateDir }), { start });
  const launch = (shellCommand: string, options: Partial<Parameters<typeof manager.start>[0]> = {}) =>
    manager.start({ scope: "one", cwd: ".", hardTimeoutMs: 5000, idleTimeoutMs: 5000, yieldAfterMs: null,
      shellCommand, ...options });
  const finishAll = () => { for (const finish of running.values()) finish(); };
  return { fixture, running, submitted, start, launch, manager, finishAll };
}

test.each([5, 7])("a burst of %i commands waits for capacity and starts each command once", async count => {
  const h = await heldProcesses();
  const batch = Array.from({ length: count }, (_, i) => h.launch(String(i)));
  const results = Promise.allSettled(batch);
  await vi.waitFor(() => expect(h.running.size).toBe(4));
  expect([...h.running.keys()].sort()).toEqual(["0", "1", "2", "3"]);
  for (let i = 4; i < count; i++) {
    h.running.get(String(i - 4))!();
    await vi.waitFor(() => expect(h.submitted.at(-1)).toBe(String(i)));
    expect(h.running.size).toBe(4);
  }
  h.finishAll();
  expect((await results).map(result => result.status)).toEqual(batch.map(() => "fulfilled"));
  expect(h.submitted).toHaveLength(count);
});

test("a running receipt holds a slot, cancellation unblocks the queue, and sessions stay independent", async () => {
  const h = await heldProcesses();
  const active = await Promise.all([0, 1, 2, 3].map(i => h.launch(String(i), { yieldAfterMs: 10 })));
  expect(active.every(receipt => receipt.status === "running")).toBe(true);
  const waiting = Promise.allSettled([h.launch("waiting")]);
  const other = await h.launch("other", { scope: "two", yieldAfterMs: 10 });
  expect(other.status).toBe("running");
  expect(h.submitted).not.toContain("waiting");
  await h.manager.cancel({ processId: active[0]!.processId, scope: "one" });
  await vi.waitFor(() => expect(h.running.has("waiting")).toBe(true));
  h.finishAll();
  expect(await waiting).toMatchObject([{ status: "fulfilled", value: { exitCode: 0 } }]);
});

test("an aborted or expired waiter cannot start later or prevent a live waiter from starting", async () => {
  const h = await heldProcesses();
  const active = [0, 1, 2, 3].map(i => h.launch(String(i)));
  await vi.waitFor(() => expect(h.running.size).toBe(4));
  const abort = new AbortController();
  const cancelled = h.launch("cancelled", { abortSignal: abort.signal });
  const expired = h.launch("expired", { hardTimeoutMs: 30 });
  const shortWait = h.launch("yielded", { yieldAfterMs: 30 });
  const results = Promise.allSettled([cancelled, expired, shortWait]);
  const live = h.launch("live");
  abort.abort();
  expect(await results).toMatchObject([
    { status: "rejected", reason: { code: "exec_aborted" } },
    { status: "rejected", reason: { code: "exec_process_limit_reached" } },
    { status: "rejected", reason: { code: "exec_process_limit_reached" } },
  ]);
  h.running.get("0")!();
  await vi.waitFor(() => expect(h.running.has("live")).toBe(true));
  expect(h.submitted).toHaveLength(5);
  const timeout = h.start.mock.calls.find(([request]) => request.command === "live")![0].timeoutMs;
  expect(timeout).toBeLessThan(5000);
  h.finishAll();
  await Promise.all([...active, live]);
});

test("a sandbox launch failure hands the slot to the next command without replay", async () => {
  const h = await heldProcesses();
  const active = [0, 1, 2, 3].map(i => h.launch(String(i)));
  await vi.waitFor(() => expect(h.running.size).toBe(4));
  h.start.mockRejectedValueOnce(new Error("startup"));
  const results = Promise.allSettled([h.launch("broken"), h.launch("next")]);
  h.running.get("0")!();
  await vi.waitFor(() => expect(h.running.has("next")).toBe(true));
  h.finishAll();
  await Promise.all(active);
  expect(await results).toMatchObject([
    { status: "rejected", reason: { code: "exec_sandbox_start_failed" } },
    { status: "fulfilled", value: { exitCode: 0 } },
  ]);
  expect(h.start).toHaveBeenCalledTimes(6);
});

test("a command aborted during handoff frees its reservation before the next start", async () => {
  const h = await heldProcesses();
  const active = [0, 1, 2, 3].map(i => h.launch(String(i)));
  await vi.waitFor(() => expect(h.running.size).toBe(4));
  const abort = new AbortController();
  const beforeStart = vi.fn(async () => abort.abort());
  const results = Promise.allSettled([
    h.launch("cancelled", { abortSignal: abort.signal, beforeStart }),
    h.launch("next"),
  ]);
  expect(beforeStart).not.toHaveBeenCalled();
  h.running.get("0")!();
  await vi.waitFor(() => expect(h.running.has("next")).toBe(true));
  expect(beforeStart).toHaveBeenCalledOnce();
  expect(h.submitted).not.toContain("cancelled");
  h.finishAll();
  await Promise.all(active);
  expect(await results).toMatchObject([
    { status: "rejected", reason: { code: "exec_aborted" } },
    { status: "fulfilled", value: { exitCode: 0 } },
  ]);
});

test.each([false, true])("request disposal prevents dispatch after a sandbox staging wait (caller signal: %s)", async withCaller => {
  const h = await heldProcesses();
  const request = h.fixture.createRequest();
  const caller = new AbortController();
  const dispatch = h.start.getMockImplementation()!;
  let release!: () => void;
  const capacity = new Promise<void>(resolve => { release = resolve; });
  h.start.mockImplementationOnce(async command => {
    await capacity;
    command.signal?.throwIfAborted();
    return dispatch(command);
  });
  const pending = request.handlers.exec({ cwd: ".", command: "waiting" }, {
    ...request.executionContext,
    ...(withCaller ? { abortSignal: caller.signal } : {}),
  });
  await vi.waitFor(() => expect(h.start).toHaveBeenCalledOnce());
  await request.resources.dispose();
  release();
  const result = await pending;
  expect(caller.signal.aborted).toBe(false);
  expect(h.submitted).toEqual([]);
  expect(result).toMatchObject({ ok: false, errorCode: "exec_aborted" });
});

test("a sandbox child returned after request disposal is cancelled before registration", async () => {
  const h = await heldProcesses();
  const originalStart = h.start.getMockImplementation()!;
  const close = new AbortController();
  const onStarted = vi.fn();
  h.start.mockImplementationOnce(async request => {
    const child = await originalStart(request);
    close.abort();
    // Real process termination can take longer than the remaining yield interval.
    return { ...child, cancel() { setTimeout(() => child.cancel(), 35); } };
  });
  const result = await h.launch("opening", { disposalSignal: close.signal, onStarted, yieldAfterMs: 5 });
  expect(result).toMatchObject({ status: "settled", terminationReason: "aborted", exitCode: 130 });
  expect(onStarted).not.toHaveBeenCalled();
  expect(h.running.size).toBe(0);
});

test("disposing the request closes queued starts before cancelling active processes", async () => {
  const h = await heldProcesses();
  const request = h.fixture.createRequest();
  const run = (command: string) => request.handlers.exec({ cwd: ".", command }, request.executionContext);
  const active = [0, 1, 2, 3].map(i => run(String(i)));
  await vi.waitFor(() => expect(h.running.size).toBe(4));
  const queued = run("queued");
  await new Promise<void>(resolve => setImmediate(resolve));
  await request.resources.dispose();
  expect(await queued).toMatchObject({ ok: false, errorCode: "exec_aborted" });
  await Promise.all(active);
  expect(h.submitted).toHaveLength(4);
  expect(h.running.size).toBe(0);
});
