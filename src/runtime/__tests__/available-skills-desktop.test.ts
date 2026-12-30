import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { createKnowledgeSkillsToolModule } from "../capabilities/knowledge-skills/tool-module.js";
import { projectAvailableTools } from "../capabilities/tool-availability.js";
import { projectAvailableSkills } from "../knowledge-skills/available-skills.js";
import { builtinKnowledgeSkillStore } from "../knowledge-skills/catalog.js";
import { createRuntimeKnowledgeSkillStore } from "../knowledge-skills/personal-store.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createSchedulerRuntimeFixture, scheduledModelMessages } from "./support/scheduler-runtime-fixture.js";
import { systemRequestPluginFixture } from "./support/system-request-plugin-fixture.js";

const desktop = builtinKnowledgeSkillStore.read("computer-use")!;
const policy = "execution-agent-v1";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

test.each([
  { route: "observe without input", connected: true, deny: [], offered: process.platform !== "win32" },
  { route: "observation blocked by model policy", connected: true, deny: ["computer_observe"], offered: false },
  { route: "no prepared desktop", connected: false, deny: [], offered: false },
])("EA desktop metadata and direct choices follow the prepared catalog with $route", async ({ connected, deny, offered }) => {
  const system = systemRequestPluginFixture([]);
  if (!connected) system.readHostStatus.mockResolvedValue({ paired: false, connected: false });
  const modules = await system.prepare(["computer_desktops", "computer_observe"]);
  const store = { ...builtinKnowledgeSkillStore, read: vi.fn(builtinKnowledgeSkillStore.read) };
  const tools = createConfiguredToolRegistry(undefined, [createKnowledgeSkillsToolModule(store), ...modules]);
  const fixture = await createSchedulerRuntimeFixture(policy, undefined, tools, store);
  try {
    fixture.config.modelExecutionPolicies = { "scheduled-model": { policy, plugins: { deny } } };
    await fixture.runOrdinaryRequest("Hello.");
    const input = fixture.invoke.mock.calls.find(([call]) => call.modelStep === "execution.decision")![0];
    const context = scheduledModelMessages(input).filter(message => message.role === "system")
      .map(message => message.content).join("\n");
    expect(context).toContain("[technical-work]:");
    expect(context.includes(`[${desktop.skillId}]:`)).toBe(offered);
    expect(JSON.stringify(input.format).includes(desktop.name)).toBe(offered);
    expect(store.read).not.toHaveBeenCalled();
    expect(system.executeHostOperation).not.toHaveBeenCalled();
    expect(system.native).not.toHaveBeenCalled();
  } finally { await fixture.dispose(); }
});

test("desktop discovery requires observation but explicit LIST and READ follow the environment switch", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-skill-"));
  try {
    const store = createRuntimeKnowledgeSkillStore(root);
    const registry = createConfiguredToolRegistry(undefined, [createKnowledgeSkillsToolModule(store)]);
    const ea = await registry.prepareRequest!({ rootContractId: "execution_agent" });
    const requestTools = projectAvailableTools(ea.listNormalInvocations!())!;
    const visible = () => projectAvailableSkills(store, requestTools).some(skill => skill.skillId === desktop.skillId);
    const execute = ea.getImplementations().abot_skills!;
    const listed = async () => JSON.parse((await execute({ action: "list_skills" })).content)
      .skills.some((skill: { skillId: string }) => skill.skillId === desktop.skillId);
    const read = () => execute({ action: "read_skill", skillId: desktop.name });
    expect(visible()).toBe(false);
    expect(await listed()).toBe(true);
    expect(JSON.parse((await read()).content)).toMatchObject({ skillId: desktop.skillId, content: desktop.content });

    const off = await store.builtinSkills.setEnabled(desktop.skillId, 1, false);
    expect(await listed()).toBe(false);
    expect(await read()).toMatchObject({ ok: false, errorCode: "knowledge_skill_not_found" });
    expect(await store.builtinSkills.get(desktop.skillId)).toMatchObject({ content: desktop.content, enabled: false });
    await store.builtinSkills.setEnabled(desktop.skillId, off.revision, true);
    expect(await listed()).toBe(true);
    expect((await read()).ok).toBe(true);
    expect(visible()).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
