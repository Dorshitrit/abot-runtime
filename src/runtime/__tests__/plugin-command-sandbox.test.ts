import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createCommandSandbox } from "../command-sandbox/service.js";
import { startIsolatedCommand } from "../command-sandbox/start.js";
import { createRuntimeToolPathResolver } from "../capabilities/runtime-target-path.js";

vi.mock("../command-sandbox/start.js", () => ({ startIsolatedCommand: vi.fn() }));

const directories: string[] = [];
afterEach(async () => {
  vi.resetAllMocks();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "abot-command-boundary-"));
  directories.push(parent);
  const agentWorkDir = join(parent, "work");
  const workspaceDir = join(parent, "workspace");
  const stateDir = join(parent, "state");
  await Promise.all([agentWorkDir, workspaceDir, stateDir].map(path => mkdir(path)));
  return { parent, workspaceDir, stateDir, runner: createCommandSandbox({ agentWorkDir, workspaceDir, stateDir }) };
}

test("does not send an out-of-scope host directory to the platform backend", async () => {
  const { runner, stateDir } = await fixture();
  await expect(runner.start({ command: "example", cwd: stateDir, timeoutMs: 500 })).rejects.toThrow();
  expect(startIsolatedCommand).not.toHaveBeenCalled();
});

test("an independently created resolver cannot select a project or a private session", async () => {
  const { runner, parent, workspaceDir } = await fixture();
  const project = join(parent, "selected");
  await mkdir(project);
  const paths = createRuntimeToolPathResolver({ agentWorkDir: project, workspaceDir });
  await expect(runner.start({ command: "example", cwd: ".", timeoutMs: 500 }, paths))
    .rejects.toThrow("sandbox_request_authority_unavailable");
  expect(startIsolatedCommand).not.toHaveBeenCalled();
});

test("rejects a cancelled or malformed command before preparing any workspace", async () => {
  const { runner } = await fixture();
  await expect(runner.start({ command: "example", cwd: ".", timeoutMs: 0 })).rejects.toThrow("sandbox_timeout_invalid");
  await expect(runner.start({ command: " ", cwd: ".", timeoutMs: 500 })).rejects.toThrow("sandbox_command_invalid");
  await expect(runner.start({ command: "example", cwd: ".", timeoutMs: 500, signal: AbortSignal.abort() })).rejects.toThrow();
  expect(startIsolatedCommand).not.toHaveBeenCalled();
});
