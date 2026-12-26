/** Executes installed plugin capabilities against directories created by the real packed CLI. */
export function createPackedSystemToolsProbe(): string {
  return `
{
  const assert = (await import("node:assert/strict")).default;
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  const nativePlatform = process.platform;
  assert.ok(["linux", "darwin"].includes(nativePlatform), "packed system tools require Linux or macOS");
  assert.ok(platformDescriptor, "process platform descriptor must be restorable");

  // The CLI consumer was initialized through the installed package bin. Never
  // create its work roots here: doing so would hide a broken fresh installation.
  for (const profileId of ["prod", "dev"]) {
    const initialized = config.loadRuntimeConfig({
      rootDir: initializedConsumerRoot,
      configPath: "local/runtime.config.json",
      profileId,
      env: {},
    });
    assert.equal(
      (await fs.stat(initialized.paths.agentWorkDir)).isDirectory(),
      true,
      "packed init omitted the configured " + profileId + " work root",
    );
  }
  const initializedConfig = config.loadRuntimeConfig({
    rootDir: initializedConsumerRoot,
    configPath: "local/runtime.config.json",
    profileId: "prod",
    env: {},
  });
  const modes = [{ platform: nativePlatform, label: "native-" + nativePlatform }];
  if (nativePlatform === "linux") {
    modes.push({ platform: "darwin", label: "simulated-darwin-on-linux" });
  }

  async function requireToolSuccess(registry, tool, params, label) {
    const result = await registry.execute({ tool, params });
    assert.equal(result.ok, true, "packed " + label + " " + tool + " failed: " + JSON.stringify(result));
    return result;
  }

  async function requireArtifactBytes(logicalPath, expected, label) {
    const actual = await fs.readFile(path.join(initializedConfig.paths.agentWorkDir, logicalPath));
    assert.deepEqual(actual, Buffer.from(expected, "utf8"), "packed " + label + " artifact bytes: " + logicalPath);
  }

  try {
    for (const mode of modes) {
      // Linux also exercises the Darwin branch of the installed plugins.
      // It is deliberately labelled simulation, not native Mac validation.
      Object.defineProperty(process, "platform", { ...platformDescriptor, value: mode.platform });
      const registry = defaultAdapters.createDefaultToolRegistry(initializedConfig);
      const run = (command) => requireToolSuccess(registry, "exec", { command }, mode.label);
      const filename = "packed-system-" + mode.label + ".txt";
      const initial = "alpha\\npacked-original-" + mode.label + " שלום\\nomega\\n";
      await run("printf '%s' '" + initial + "' > '" + filename + "'");
      await requireArtifactBytes(filename, initial, mode.label);

      const read = await run("cat '" + filename + "'");
      assert.equal(read.stdout, initial, "packed exec omitted expected UTF-8 content");

      const editedLine = "packed-edited-" + mode.label + " שלום";
      await run("sed '2s/.*/" + editedLine + "/' '" + filename + "' > edited.tmp && mv edited.tmp '" + filename + "'");
      const edited = "alpha\\n" + editedLine + "\\nomega\\n";
      await requireArtifactBytes(filename, edited, mode.label);

      const nestedPath = "packed-" + mode.label + "/nested/created.txt";
      await run("mkdir -p '" + path.dirname(nestedPath) + "' && cp '" + filename + "' '" + nestedPath + "'");
      await requireArtifactBytes(nestedPath, edited, mode.label);

      const directoryView = await run("ls -1 .");
      assert.ok(directoryView.stdout.split("\\n").includes(filename), "packed directory inspection omitted the created file");
      const fileView = await run("sed -n '2p' '" + filename + "'");
      assert.equal(fileView.stdout, editedLine + "\\n", "packed file inspection omitted the edited line");

      const names = await requireToolSuccess(registry, "local_search", {
        query: filename, path: ".", mode: "names",
      }, mode.label);
      assert.ok(names.content.includes(filename), "packed filename search omitted the created file");
      const directoryMatches = await requireToolSuccess(registry, "local_search", {
        query: editedLine, path: ".", mode: "content",
      }, mode.label);
      assert.ok(directoryMatches.content.includes(filename), "packed directory search omitted the edited file");
      const fileMatches = await requireToolSuccess(registry, "local_search", {
        query: editedLine, path: filename, mode: "content",
      }, mode.label);
      assert.ok(fileMatches.content.includes(editedLine), "packed stdin search omitted the edited text");

      const execPath = "packed-exec-" + mode.label + ".txt";
      const execContent = "packed-exec-" + mode.label;
      await requireToolSuccess(registry, "exec", {
        command: "printf '%s' '" + execContent + "' > '" + execPath + "'",
        cwd: ".",
      }, mode.label);
      await requireArtifactBytes(execPath, execContent, mode.label);
    }
  } finally {
    Object.defineProperty(process, "platform", platformDescriptor);
  }
  console.log("packed system tools verified: " + modes.map(({ label }) => label).join(", "));
}
`;
}
