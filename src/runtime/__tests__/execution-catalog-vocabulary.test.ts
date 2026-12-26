import { expect, test } from "vitest";
import { resolveToolSearch } from "../steps/execution-agent/tool-search.js";
import { createFullCatalogDecisionFixture, loadFullExecutionCatalog } from "./support/execution-full-catalog-fixture.js";

const { descriptors, availableTools, searchTools } = loadFullExecutionCatalog();

async function catalogSearch() {
  const { request } = await createFullCatalogDecisionFixture(descriptors, undefined, availableTools, { searchTools });
  return (query: string) => resolveToolSearch(request, { action: "search_tools", query }).discovery.capabilityIds;
}

test("every eligible operation remains the first result for its exact ID", async () => {
  const search = await catalogSearch();
  for (const { capabilityId, localSearchSource } of descriptors) {
    const results = search(capabilityId);
    if (localSearchSource?.kind === "names") expect(results, capabilityId).not.toContain(capabilityId);
    else expect(results[0], capabilityId).toBe(capabilityId);
  }
});

test("natural lookups find the intended action among competing sources", async () => {
  const search = await catalogSearch();
  for (const [query, operation] of [
    ["search documents", "search_local_files"],
    ["recall preference", "search_memory"],
    ["open email conversation", "read_thread"],
    ["read webpage", "fetch_one"],
    ["remember preference", "add_memory"],
    ["forget a memory", "delete_memory"],
    ["take screenshot", "observe_computer_desktop"],
    ["find installed apps", "discover_system_applications"],
    ["show upcoming reminders", "list"],
    ["reschedule weekly reminder", "update_weekly"],
    ["reactivate scheduled task", "resume"],
    ["delete reminder", "cancel"],
    ["trigger reminder immediately", "run_now"],
    ["check workflow", "validate_draft"],
  ] as const) {
    expect(search(query)[0], query).toBe(operation);
  }
});

test("paraphrases survive the result limit and preserve related reads", async () => {
  const search = await catalogSearch();
  for (const [query, operation] of [
    ["find procedures", "list_skills"],
    ["open playbook", "read_skill"],
    ["wait for more command output", "wait_for_process"],
    ["run shell command", "execute_command"],
    ["write file", "execute_command"],
    ["edit files", "execute_command"],
    ["run tests", "execute_command"],
    ["calendar free slots", "suggest_time"],
    ["build new workflow", "create_automation_draft"],
    ["edit workflow", "apply_automation_draft_changes"],
  ] as const) {
    expect(search(query), query).toContain(operation);
  }
  expect(search("reschedule one-time reminder")).toEqual(expect.arrayContaining(["update_once", "list"]));
});

test("the shell plugin exposes process cancellation through its terminal vocabulary", async () => {
  const search = await catalogSearch();
  expect(search("terminate terminal command")).toContain("cancel_process");
});
