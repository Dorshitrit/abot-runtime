/** File bytes are RAW. Control responses must use an offered frame. */
export function filePayloadOutput(messages: unknown, body: string, outcome: "write" | "abort" | "evidence" | "lookup" = "write"): string {
  for (const { content } of messages as readonly { content: string }[]) {
    if (!content.startsWith('{"kind":"execution_file_assignment_v1"')) continue;
    if (outcome === "write") return body;
    const { outputProtocol } = JSON.parse(content);
    const prefix = outputProtocol[`${outcome}Prefix`];
    if (!prefix) throw new Error("file_payload_control_not_offered");
    return prefix + body + outputProtocol.suffix;
  }
  throw new Error("file_payload_output_protocol_missing");
}
