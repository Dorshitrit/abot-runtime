import { expect, test } from "vitest";
import { createEnvironmentPathsFixture } from "./support/environment-paths-fixture.js";

test("keeps the sandbox setting absent in existing configurations", async () => {
  const fixture = await createEnvironmentPathsFixture();
  try {
    const config = fixture.load(undefined, { LLM_RUNTIME_TOOL_SANDBOX_ENABLED: "true" });
    expect(config).not.toHaveProperty("toolSandboxEnabled");
  } finally {
    await fixture.dispose();
  }
});

test.each([true, false])("loads toolSandboxEnabled = %s from the configuration file", async (enabled) => {
  const fixture = await createEnvironmentPathsFixture();
  try {
    Object.assign(fixture.source, { toolSandboxEnabled: enabled });
    await fixture.save();
    const config = fixture.load(undefined, { LLM_RUNTIME_TOOL_SANDBOX_ENABLED: String(!enabled) });
    expect(config.toolSandboxEnabled).toBe(enabled);
  } finally {
    await fixture.dispose();
  }
});

test.each([null, "false", 0])("rejects non-boolean toolSandboxEnabled = %s", async (value) => {
  const fixture = await createEnvironmentPathsFixture();
  try {
    Object.assign(fixture.source, { toolSandboxEnabled: value });
    await fixture.save();
    expect(() => fixture.load()).toThrow("toolSandboxEnabled must be a boolean");
  } finally {
    await fixture.dispose();
  }
});
