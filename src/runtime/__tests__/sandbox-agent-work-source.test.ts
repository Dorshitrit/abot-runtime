import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createRuntimeToolPathResolver } from "../capabilities/runtime-target-path.js";
import { captureAgentWorkSource, isAgentWorkSource } from "../command-sandbox/agent-work-source.js";
import { prepareCommandProject } from "../command-sandbox/project-command.js";
import type { SandboxProjectIdentity } from "../command-sandbox/request-authority.js";

let home: string, runtimeState: string, agentWork: string, scratch: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "abot-agent-work-")));
  // The default layout keeps the agent work folder inside the environment's runtime state.
  runtimeState = join(home, ".runtime", "dev");
  agentWork = join(runtimeState, "agent-work");
  scratch = join(home, "scratch");
  await Promise.all([mkdir(agentWork, {recursive: true}), mkdir(scratch)]);
});
afterEach(() => rm(home, {force: true, recursive: true}));

const host = (configured = agentWork) => ({agentWorkDir: configured, workspaceDir: configured,
  stateDir: join(runtimeState, "command-sandbox"), runtimeStateRoot: runtimeState});
function target(directory: string, projectIdentity: SandboxProjectIdentity | undefined) {
  const resolved = createRuntimeToolPathResolver({agentWorkDir: directory, workspaceDir: directory})
    .resolve(".", {requirePath: true, allowedLocations: ["agent_work", "workspace"]});
  return {...resolved, projectIdentity};
}
const signal = () => new AbortController().signal;

test("the configured agent work folder is staged and receives the command's changes", async () => {
  await writeFile(join(agentWork, "list.txt"), "one\ntwo\n");
  const source = await captureAgentWorkSource(agentWork);
  expect(isAgentWorkSource(source)).toBe(true);
  const prepared = await prepareCommandProject(target(agentWork, source), host(), scratch, true, signal());
  expect(prepared.workspace.baseline.files.get("list.txt")?.text).toBe("one\ntwo\n");
  const receipt = await prepared.save([
    {path: "list.txt", after: "one\ntwo\nthree\n", executable: false},
    {path: "notes/new.txt", after: "created", executable: false},
  ], signal());
  expect(receipt).toMatchObject({appliedFiles: 2});
  expect(await readFile(join(agentWork, "list.txt"), "utf8")).toBe("one\ntwo\nthree\n");
  expect(await readFile(join(agentWork, "notes/new.txt"), "utf8")).toBe("created");
});

test("a missing or policy-rejected folder is not captured as a source", async () => {
  expect(await captureAgentWorkSource(undefined)).toBeUndefined();
  expect(await captureAgentWorkSource(join(home, "absent"))).toBeUndefined();
  expect(await captureAgentWorkSource(tmpdir())).toBeUndefined();
  const protectedName = join(home, ".ssh");
  await mkdir(protectedName);
  expect(await captureAgentWorkSource(protectedName)).toBeUndefined();
});

test.skipIf(process.platform === "win32")("an alias of the folder is not captured as a source", async () => {
  const alias = join(home, "alias");
  await symlink(agentWork, alias, "dir");
  expect(await captureAgentWorkSource(alias)).toBeUndefined();
});

test("only the configured folder may be a source inside runtime state or receive automatic writeback", async () => {
  const other = join(runtimeState, "other");
  await mkdir(other);
  const forged = {...(await captureAgentWorkSource(agentWork))!, directory: other};
  await expect(prepareCommandProject(target(other, forged), host(), scratch, true, signal()))
    .rejects.toThrow("sandbox_workspace_protected_root");
  const source = await captureAgentWorkSource(agentWork);
  const prepared = await prepareCommandProject(target(agentWork, source), host(), scratch, true, signal());
  await rm(agentWork, {recursive: true});
  await expect(prepared.save([{path: "late.txt", after: "late", executable: false}], signal()))
    .rejects.toThrow("sandbox_project_source_changed");
});
