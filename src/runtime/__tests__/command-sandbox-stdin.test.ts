import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { readFrames, writeFrame } from "../command-sandbox/bridge/frames.js";
import { parseStart } from "../command-sandbox/bridge/guest-input.js";
import { getManagedGuestInvocation } from "../command-sandbox/host/readiness.js";
import { createCommandSandbox } from "../command-sandbox/service.js";

vi.mock("../command-sandbox/host/readiness.js", () => ({getManagedGuestInvocation: vi.fn()}));
afterEach(() => { vi.resetAllMocks(); });

const request = {command: "cat", cwd: ".", timeoutMs: 10_000};
const payload = ' \tשלום 🌍\r\n{"type":"run"}\n\0' + "界".repeat(24_000);

test.each([
  {version: 1, stdin: undefined},
  {version: 2, stdin: ""},
  {version: 2, stdin: payload},
])("captures the input before dispatch and keeps the v$version bridge lease open", async ({version, stdin}) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "abot-stdin-")));
  const pipe = new PassThrough(), stdout = new PassThrough();
  const transport = {stdin: pipe, stdout, started: Promise.resolve(), closed: Promise.resolve(0),
    cancel() { pipe.destroy(); stdout.destroy(); }};
  const release = vi.fn(async () => {});
  vi.mocked(getManagedGuestInvocation).mockResolvedValue({transport, release, openWarm: undefined});
  const sandbox = createCommandSandbox({agentWorkDir: root, workspaceDir: root, stateDir: join(root, "state")});
  const input = {...request, stdin};
  const execution = sandbox.start(input).then(child => child.completion);
  input.stdin = "changed after dispatch";
  const frames = readFrames(pipe, 1024 * 1024);
  try {
    const first = await Promise.race([frames.next(), execution.then(() => { throw new Error("early exit"); })]);
    const expected = stdin === undefined ? {} : {stdin};
    expect(first.value).toEqual({type: "start", version, ...request, ...expected});
    expect(parseStart(first.value)).toEqual({command: "cat", relativeCwd: ".", timeoutMs: request.timeoutMs, ...expected});
    expect((await frames.next()).value).toEqual({type: "run"});
    expect(pipe.writableEnded).toBe(false);
    await writeFrame(stdout, {type: "done", exitCode: 0, timedOut: false, omitted: 0});
    stdout.end();
    await expect(execution).resolves.toMatchObject({exitCode: 0});
    expect(release).toHaveBeenCalledOnce();
  } finally {
    transport.cancel();
    await execution.catch(() => {});
    await rm(root, {recursive: true, force: true});
  }
}, 15_000);

test("rejects invalid input on both sides of the bridge before acquiring a guest", async () => {
  const sandbox = createCommandSandbox({agentWorkDir: ".", workspaceDir: ".", stateDir: "."});
  const header = {type: "start", ...request};
  for (const stdin of [false, null, 7, {}, "\ud800", "界".repeat(44_000)]) {
    await expect(sandbox.start({...request, stdin: stdin as string})).rejects.toThrow("sandbox_stdin_invalid");
    expect(() => parseStart({...header, version: 2, stdin})).toThrow("sandbox_bridge_header_invalid");
  }
  expect(getManagedGuestInvocation).not.toHaveBeenCalled();
  expect(() => parseStart({...header, version: 1, stdin: ""})).toThrow("sandbox_bridge_header_invalid");
  expect(() => parseStart({...header, version: 2})).toThrow("sandbox_bridge_header_invalid");
});
