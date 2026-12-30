import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { expect, onTestFinished, test, vi } from "vitest";
import type { SandboxCommandProcess, SandboxCommandResult } from "../../plugin-contract/command-sandbox.js";
import { acquireFileLock } from "../adapters/long-term-memory/file-lock/acquisition.js";
import { startInSourceQueue } from "../command-sandbox/source-queue.js";

async function fixture() {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "abot-queue-")));
  onTestFinished(() => rm(stateDir, {recursive: true, force: true}));
  const source = {stateDir, sessionId: "private"};
  const start = (launch: () => Promise<SandboxCommandProcess>, timeout = AbortSignal.timeout(10_000),
    cancel = new AbortController()) => startInSourceQueue(source, AbortSignal.any([timeout, cancel.signal]),
      timeout, () => cancel.abort(), launch);
  return {start, stateDir};
}

function processFixture() {
  let finish!: (result: SandboxCommandResult) => void;
  const completion = new Promise<SandboxCommandResult>(resolve => { finish = resolve; });
  const stdout = new PassThrough(), stderr = new PassThrough();
  const cancel = vi.fn();
  const launch = vi.fn(async () => ({completion, stdout, stderr, cancel}));
  return {launch, cancel, interrupt() {
    stdout.destroy();
    stderr.destroy();
    finish({exitCode: null, timedOut: true});
  }, finish() {
    stdout.end("output");
    stderr.end("diagnostic");
    finish({exitCode: 0, appliedFiles: 1});
  }};
}

test("waiting handles can be cancelled, disposed or timed out without dispatch or losing the next waiter", async () => {
  const {start, stateDir} = await fixture();
  const owner = processFixture(), never = processFixture(), next = processFixture();
  const running = await start(owner.launch);
  expect(running.dispatchReady).toBeUndefined();
  const cancelled = await start(never.launch);
  const dispose = new AbortController();
  const disposed = await start(never.launch, undefined, dispose);
  const deadline = new AbortController();
  const expired = await start(never.launch, deadline.signal);
  const last = await start(next.launch);
  const output = text(last.stdout), diagnostic = text(last.stderr);
  const results = Promise.allSettled([cancelled.completion, disposed.completion, expired.completion]);
  cancelled.cancel();
  dispose.abort();
  deadline.abort();
  expect(await Promise.all([cancelled.dispatchReady, disposed.dispatchReady, expired.dispatchReady])).toEqual([false, false, false]);
  expect(await results).toMatchObject([
    {status: "rejected", reason: {name: "AbortError"}},
    {status: "rejected", reason: {name: "AbortError"}},
    {status: "fulfilled", value: {exitCode: null, timedOut: true}},
  ]);
  expect(next.launch).not.toHaveBeenCalled();
  owner.finish();
  await running.completion;
  expect(await last.dispatchReady).toBe(true);
  await vi.waitFor(() => expect(next.launch).toHaveBeenCalledOnce());
  next.finish();
  expect(await last.completion).toEqual({exitCode: 0, appliedFiles: 1});
  expect(await output).toBe("output");
  expect(await diagnostic).toBe("diagnostic");
  expect(never.launch).not.toHaveBeenCalled();
  expect(await readdir(stateDir)).toEqual([]);
});

test("dispatch waits for the queued child handle, independently of command completion", async () => {
  const {start} = await fixture();
  const first = processFixture(), second = processFixture();
  const owner = await start(first.launch);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const launch = vi.fn(async () => {
    await gate;
    return second.launch();
  });
  const queued = await start(launch);
  const ready = vi.fn();
  void queued.dispatchReady?.then(ready);
  first.finish();
  await owner.completion;
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  expect(ready).not.toHaveBeenCalled();
  release();
  expect(await queued.dispatchReady).toBe(true);
  second.finish();
  await queued.completion;
});

test("failed queued startup resolves dispatch as false and preserves the error for completion", async () => {
  const {start} = await fixture();
  const first = processFixture(), last = processFixture();
  const owner = await start(first.launch);
  const failure = new Error("sandbox_workspace_cwd_unavailable");
  const failed = await start(async () => { throw failure; });
  const next = await start(last.launch);
  const rejected = expect(failed.completion).rejects.toBe(failure);
  first.finish();
  await owner.completion;
  expect(await failed.dispatchReady).toBe(false);
  await rejected;
  expect(await next.dispatchReady).toBe(true);
  last.finish();
  await next.completion;
});

test("a cancellation after dispatch holds the queue until the command has actually settled", async () => {
  const {start} = await fixture();
  const first = processFixture(), second = processFixture(), third = processFixture();
  const a = await start(first.launch), b = await start(second.launch), c = await start(third.launch);
  first.finish();
  await a.completion;
  await vi.waitFor(() => expect(second.launch).toHaveBeenCalledOnce());
  b.cancel();
  expect(second.cancel).toHaveBeenCalledOnce();
  expect(third.launch).not.toHaveBeenCalled();
  second.finish();
  await b.completion;
  await vi.waitFor(() => expect(third.launch).toHaveBeenCalledOnce());
  third.finish();
  await c.completion;
});

test("another owner of the disk lease delays launch and a cancelled waiter never starts later", async () => {
  const {start, stateDir} = await fixture();
  const first = processFixture(), never = processFixture(), last = processFixture();
  const a = await start(first.launch);
  const files = await readdir(stateDir);
  expect(files).toHaveLength(1);
  first.finish();
  await a.completion;
  const release = await acquireFileLock(join(stateDir, files[0]!), {});
  try {
    const waiting = await start(never.launch);
    waiting.cancel();
    await expect(waiting.completion).rejects.toMatchObject({name: "AbortError"});
    expect(await waiting.dispatchReady).toBe(false);
    const next = await start(last.launch);
    expect(last.launch).not.toHaveBeenCalled();
    await release();
    expect(await next.dispatchReady).toBe(true);
    await vi.waitFor(() => expect(last.launch).toHaveBeenCalledOnce());
    last.finish();
    await next.completion;
    expect(never.launch).not.toHaveBeenCalled();
  } finally { await release(); }
});

test("a queued child timing out after launch closes both proxy streams even when the guest destroys its pipes", async () => {
  const {start} = await fixture();
  const first = processFixture(), second = processFixture();
  const owner = await start(first.launch);
  const pending = await start(second.launch);
  const output = text(pending.stdout), errors = text(pending.stderr);
  first.finish();
  await owner.completion;
  await vi.waitFor(() => expect(second.launch).toHaveBeenCalledOnce());
  second.interrupt();
  expect(await pending.completion).toMatchObject({timedOut: true});
  expect(await pending.dispatchReady).toBe(true);
  await Promise.all([output, errors]);
});
