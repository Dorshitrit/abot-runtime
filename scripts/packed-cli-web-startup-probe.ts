import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:net";
import { join } from "node:path";

async function bindLoopback(port: number): Promise<Server> {
  const server = createServer((socket) => socket.destroy());
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server;
}

async function closeProbe(server: Server): Promise<void> {
  const closed = once(server, "close");
  server.close();
  await closed;
}

export async function verifyPackedWebPortConflict(
  cliPath: string,
  consumerDir: string,
  reserveLoopbackPort: () => Promise<number>,
): Promise<void> {
  const occupied = await bindLoopback(0);
  try {
    const address = occupied.address();
    assert.ok(address && typeof address !== "string");
    const webPort = String(address.port);
    const gatewayPort = await reserveLoopbackPort();
    const result = spawnSync(process.execPath, [cliPath, "start"], {
      cwd: consumerDir,
      env: {
        ...process.env,
        AGENT_BRIDGE_URL: "",
        AGENT_BRIDGE_TOKEN: "",
        AGENT_BRIDGE_CONNECTION_FILE: "",
        LLM_RUNTIME_CONFIG_FILE: join(consumerDir, "local/runtime.config.json"),
        LLM_RUNTIME_WEB_BACKEND: "local",
        LLM_RUNTIME_WEB_HOST: "127.0.0.1",
        LLM_RUNTIME_WEB_PORT: webPort,
        MODEL_GATEWAY_URL: `http://127.0.0.1:${gatewayPort}`,
      },
      timeout: 20_000,
      killSignal: "SIGKILL",
      encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stdout, /Open http|web UI listening/i);
    assert.ok(result.stderr.includes(webPort));
    assert.match(result.stderr, /LLM_RUNTIME_WEB_PORT/);
    assert.doesNotMatch(result.stderr, /Unhandled 'error'|\n\s+at /);
    assert.ok(occupied.listening);
    await closeProbe(await bindLoopback(gatewayPort));
  } finally {
    await closeProbe(occupied);
  }
}
