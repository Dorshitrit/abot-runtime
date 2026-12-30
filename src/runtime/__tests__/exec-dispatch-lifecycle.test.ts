import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import type { SandboxCommandResult } from "../../plugin-sdk/index.js";
import { createExecHandlers } from "../../../plugins/exec/source/handlers.js";
import {
  createExecOutputFixture,
  disposeExecOutputFixtures,
} from "./support/exec-output-fixture.js";

afterEach(disposeExecOutputFixtures);

const automatic = {
  executionAuthority: { toolPermissionMode: "full_plus" },
} as const;
const command = { command: "example" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function setup(
  queued: boolean,
  options: { timeoutMs?: number; idleTimeoutMs?: number } = {},
) {
  const fixture = await createExecOutputFixture({
    yieldAfterMs: 15,
    ...options,
  });
  const dispatch = deferred<boolean>();
  const started = deferred<void>();
  const terminal = deferred<SandboxCommandResult>();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const finish = (exitCode: number | null) => {
    stdout.end();
    stderr.end();
    terminal.resolve({ exitCode, appliedFiles: 1 });
  };
  const cancel = vi.fn(() => finish(null));
  const start = vi.fn(async () => {
    started.resolve();
    return {
      stdout,
      stderr,
      completion: terminal.promise,
      cancel,
      ...(queued ? { dispatchReady: dispatch.promise } : {}),
    };
  });
  const handlers = createExecHandlers(
    { ...fixture.context, commandSandbox: { start } },
    fixture.settings,
  );
  return {
    handlers,
    dispatch,
    started: started.promise,
    stdout,
    stderr,
    start,
    finish,
    cancel,
  };
}

test.each([0, 2])(
  "Full+ keeps a single execution through the yield interval and delivers exit %i",
  async (exitCode) => {
    const h = await setup(false);
    const result = h.handlers.exec(command, automatic);
    await h.started;
    h.stdout.write("before\n");
    await delay(60);
    h.stderr.write("after\n");
    h.finish(exitCode);
    expect(await result).toMatchObject({
      ok: exitCode === 0,
      exitCode,
      stdout: "before\n",
      stderr: "after\n",
      data: { appliedFiles: 1, processStatus: "completed" },
    });
    expect(h.start).toHaveBeenCalledOnce();
    expect(h.cancel).not.toHaveBeenCalled();
  },
);

test.each(["ask", "full_access", undefined] as const)(
  "manual wait preserves the cursor in %s",
  async (mode) => {
    const h = await setup(true);
    const settled = deferred<void>();
    const context = {
      ...(mode ? { executionAuthority: { toolPermissionMode: mode } } : {}),
      requestWork: {
        trackUntil(done: Promise<void>) {
          void done.then(settled.resolve);
        },
      },
    };
    const queued = await h.handlers.exec(command, context);
    expect(queued).toMatchObject({
      ok: false,
      errorCode: "exec_process_running",
      data: { processStatus: "queued", nextCursor: 1 },
    });
    const process_id = String(queued.data!.processId);
    expect(queued.error).toContain(process_id);
    expect(queued.error).toContain("cursor=1");
    h.dispatch.resolve(true);
    h.stdout.write("seen once");
    const running = await h.handlers.exec_wait(
      { process_id, cursor: 1 },
      context,
    );
    expect(running).toMatchObject({
      stdout: "seen once",
      data: { processStatus: "running", nextCursor: 2 },
    });
    h.finish(0);
    await settled.promise;
    await expect(
      h.handlers.exec_wait({ process_id, cursor: 2 }, context),
    ).resolves.toMatchObject({ ok: true, stdout: "", exitCode: 0 });
    expect(h.start).toHaveBeenCalledOnce();
  },
);

test("sandbox queue time does not burn the idle allowance, silence after dispatch does", async () => {
  const h = await setup(true, { idleTimeoutMs: 50 });
  const result = h.handlers.exec(command, automatic);
  await h.started;
  await delay(110);
  expect(h.cancel).not.toHaveBeenCalled();
  h.dispatch.resolve(true);
  await expect(result).resolves.toMatchObject({
    errorCode: "exec_idle_timeout",
    exitCode: 124,
  });
  expect(h.cancel).toHaveBeenCalledOnce();
});

test("a queued Full+ command retains the hard deadline", async () => {
  const h = await setup(true, { timeoutMs: 90, idleTimeoutMs: 20 });
  await expect(h.handlers.exec(command, automatic)).resolves.toMatchObject({
    errorCode: "exec_hard_timeout",
    exitCode: 124,
  });
  h.dispatch.resolve(false);
  expect(h.cancel).toHaveBeenCalledOnce();
});

test.each([true, false])(
  "Full+ user stop reaches the original handle (queued=%s)",
  async (queued) => {
    const h = await setup(queued);
    const control = new AbortController();
    const result = h.handlers.exec(command, {
      ...automatic,
      abortSignal: control.signal,
    });
    await h.started;
    await delay(40);
    control.abort();
    await expect(result).resolves.toMatchObject({ errorCode: "exec_aborted" });
    expect(h.cancel).toHaveBeenCalledOnce();
    expect(h.start).toHaveBeenCalledOnce();
  },
);
