import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import type { ModelGatewayClient } from "../ports.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { createKnowledgeSkillsToolModule } from "../capabilities/knowledge-skills/tool-module.js";
import { createRuntimeKnowledgeSkillStore } from "../knowledge-skills/personal-store.js";
import { createKnowledgeSkillStore } from "../knowledge-skills/store.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createSchedulerRuntimeFixture } from "./support/scheduler-runtime-fixture.js";
import { decision, messages } from "./support/knowledge-skills-request-fixture.js";

const marker = "Full content already in context.";
const guide = { skillId: "guide", name: "Reference", description: "A procedure.", content: "Initial system guidance." };
const personal = { name: "Notes", description: "A convention.", content: "Personal convention." };

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

test.each([false, true])("EA marks only full current documents across real turns, stable prefix=%s", async stable => {
  const dir = await mkdtemp(join(tmpdir(), "ea-skill-context-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const packaged = createKnowledgeSkillStore([guide]);
  const read = vi.fn(packaged.read);
  const store = createRuntimeKnowledgeSkillStore(dir, { ...packaged, read });
  const skill = await store.create(personal);
  const module = createKnowledgeSkillsToolModule(store);
  const execute = vi.fn(module.implementation);
  const registry = createConfiguredToolRegistry(undefined, [{ ...module, implementation: execute }]);
  const f = await createSchedulerRuntimeFixture("execution-agent-v1", undefined, registry, store);
  try {
    if (stable) {
      f.config.models = {
        ...f.config.models, providers: { openai: { type: "openai" } },
        profiles: { "scheduled-model": { provider: "openai", model: "scripted", contextWindowTokens: 64000,
          options: { prompt_cache_options: { mode: "implicit" } } } },
      };
    }
    let compactHistory = false;
    const count = vi.fn<NonNullable<ModelGatewayClient["countInputTokens"]>>(async input => ({
      inputTokens: compactHistory && input.modelStep === "execution.decision" &&
        JSON.stringify(input.messages).includes("runtime_execution_history_turn_v1") ? 63_500 : 3200,
      profileId: "scheduled-model", provider: stable ? "openai" : "ollama",
      model: "scripted", contextWindowTokens: 64000, source: "provider_input_token_count" as const,
    }));
    f.application.services.models.countInputTokens = count;
    const send = async (requestId: string, text: string) => {
      const events: Record<string, unknown>[] = [];
      await f.application.requests.handle({
        send(value: string) { events.push(JSON.parse(value)); },
      } as unknown as WebSocket, {
        type: "run_request", requestId, sessionId: "session", text, agentMode: "reasoning",
        modelPreference: { profileId: "scheduled-model", scope: "all" }, toolPermissionMode: "full_access",
      });
      expect(events.some(e => e.type === "completed")).toBe(true);
    };
    const catalogs = () => f.invoke.mock.calls.map(([input]) => input)
      .filter(input => input.modelStep === "execution.decision")
      .map(input => {
        const index = messages(input).findIndex(m => m.role === "system" && m.content.startsWith("Available Skills"));
        if (stable) expect(index).toBeGreaterThan(0);
        else expect(index).toBe(0);
        return messages(input)[index]!.content.split("\n")[1]!;
      });
    f.invoke.mockResolvedValueOnce({ text: decision({ action: "read_skills", names: [guide.name, skill.name] }), meta: {} });
    await send("initial", "Use both references. Quoted text: " + guide.content);
    expect(catalogs()[0]).not.toContain(marker);
    expect(catalogs()[1]).toContain("[guide]: " + marker);
    expect(catalogs()[1]).toContain("[" + skill.skillId + "]: " + marker);
    await send("followup", "Continue using the same references.");
    expect(catalogs()[2]).toEqual(catalogs()[1]);
    expect(execute).toHaveBeenCalledTimes(1);
    await store.update(skill.skillId, skill.revision, { content: "Updated convention." });
    await send("later", "Use the same references again.");
    expect(catalogs()[3]).toContain("[guide]: " + marker);
    expect(catalogs()[3]).toContain("[" + skill.skillId + "]: " + personal.description);
    const latest = messages(f.invoke.mock.calls.at(-2)![0]);
    expect(JSON.stringify(latest)).toContain(personal.content);
    expect(JSON.stringify(latest)).not.toContain("Updated convention.");
    // Packaged documents do not carry revisions. The same ID and name cannot establish freshness.
    read.mockImplementation(id => id === guide.skillId ? { ...guide, content: "New instructions." } : undefined);
    await send("changed", "Continue after a catalog update.");
    expect(catalogs()[4]).not.toContain(marker);
    read.mockImplementation(packaged.read);
    compactHistory = true;
    f.invoke.mockResolvedValueOnce({ text: JSON.stringify({ summary: "Earlier guidance: " + guide.content }), meta: {} });
    await send("compacted", "Continue after compaction.");
    expect(f.invoke.mock.calls.at(-3)![0].modelStep).toBe("context.compact");
    expect(catalogs()[5]).toContain("[guide]: " + guide.description);
    expect(catalogs()[5]).not.toContain(marker);
    const compacted = JSON.stringify(messages(f.invoke.mock.calls.at(-2)![0]));
    expect(compacted).toContain("Earlier guidance: " + guide.content);
    expect(compacted).not.toContain("runtime_execution_history_turn_v1");
    expect(execute).toHaveBeenCalledTimes(1);
    for (const [input] of f.invoke.mock.calls) {
      if (input.modelStep !== "execution.decision") expect(JSON.stringify(messages(input))).not.toContain(marker);
      else expect(count.mock.calls.some(([measured]) =>
        JSON.stringify(measured.messages) === JSON.stringify(input.messages))).toBe(true);
    }
  } finally {
    await f.dispose();
  }
});
