import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

/** Ephemeral loopback fixture. Trust is confined to the packed consumer process. */
export async function createPackedLoopbackTls(home: string) {
  const directory = join(home, "loopback-tls");
  await mkdir(directory, { mode: 0o700 });
  const configPath = join(directory, "openssl.cnf");
  const keyPath = join(directory, "key.pem");
  const certPath = join(directory, "cert.pem");
  const cleanup = () => rm(directory, { recursive: true, force: true });
  try {
    await writeFile(keyPath, "", { mode: 0o600 });
    await writeFile(configPath, `[req]
prompt = no
distinguished_name = identity
x509_extensions = server
[identity]
CN = localhost
[server]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost,IP:127.0.0.1
`, { mode: 0o600 });
    await promisify(execFile)("openssl", ["req", "-new", "-x509", "-nodes", "-newkey",
      "rsa:2048", "-sha256", "-days", "1", "-config", configPath,
      "-keyout", keyPath, "-out", certPath], { timeout: 15_000 });
    const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
    await rm(keyPath);
    return { key, cert, certPath, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
