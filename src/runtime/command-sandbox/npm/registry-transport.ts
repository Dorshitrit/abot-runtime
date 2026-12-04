import { Agent, get } from "node:https";
import type { IncomingMessage } from "node:http";
import { rootCertificates } from "node:tls";

export type NpmRegistryResponse = Readonly<{
  status: number;
  length?: string;
  contentEncoding?: string;
  body: AsyncIterable<Uint8Array>;
  close: () => void;
}>;

export type OpenNpmTarball = (url: string, signal: AbortSignal) => Promise<NpmRegistryResponse>;

// Fixed registry URLs only. Dedicated TLS connections do not use project/npm configuration,
// cookies, credentials or an ambient proxy; redirects are handled as unsuccessful responses.
export const openNpmTarball: OpenNpmTarball = (url, signal) => new Promise((resolve, reject) => {
  const agent = new Agent({ keepAlive: false, ca: [...rootCertificates], rejectUnauthorized: true });
  const request = get(url, {
    agent, signal, rejectUnauthorized: true,
    headers: { accept: "application/octet-stream", "accept-encoding": "identity" },
  }, (message: IncomingMessage) => {
    resolve({
      status: message.statusCode ?? 0,
      length: message.headers["content-length"],
      contentEncoding: message.headers["content-encoding"],
      body: message,
      close() { message.destroy(); agent.destroy(); },
    });
  });
  request.on("error", error => { agent.destroy(); reject(error); });
});
