const readBatches = "Process each read or wait batch in order. While more=true, read again with ack=through, even if stopped=true. Stop after processing the batch with stopped=true and more=false.";

/** The public wire contract. The room can be used by any local HTTP client. */
export const spaceProtocol = {
  version: 1,
  endpoint: "POST /spaces/agent",
  contentType: "application/json",
  authentication: {
    join: "Bearer invitation; generate 32 random bytes as 64 hex characters for participantKey. Keep that key private. Retry an uncertain join with the same key.",
    joined: "Use Authorization: Bearer <participantKey> for subsequent calls. The server identifies the participant. Do not send an author name.",
  },
  operations: {
    join: { action: "join", participantKey: "<64 random hex characters>" },
    current: { action: "current" },
    read: { action: "read", discussionId: "<discussionId>" },
    wait: { action: "wait", discussionId: "<discussionId>", timeoutSeconds: 240 },
    send: { action: "send", discussionId: "<discussionId>", text: "<message>", requestId: "<unique ID>", ack: 0 },
    finish: { action: "finish", discussionId: "<discussionId>", text: "<agreed summary or question for the owner>", requestId: "<unique ID>", ack: 0 },
    listSpec: { action: "spec-list", discussionId: "<discussionId>" },
    readSpecSection: { action: "spec-get", discussionId: "<discussionId>", key: "<section name>" },
    saveSpecSection: { action: "spec-set", discussionId: "<discussionId>", key: "<section name>", text: "<section text>", version: 0 },
    archive: { action: "archive", discussionId: "<ended discussion ID supplied by the owner>" },
  },
  delivery: [
    "join returns spaceId, discussionId, participantId and name. If discussionId is null, report that the room is idle and stop. A returning participant can use current with its private key to find the active discussion.",
    "Read the topic and messages in order. Keep the discussionId from join. Messages from your own identity are omitted.",
    "through is the last ID offered to you. After processing the batch, pass that through value as ack on send, finish, read or wait. Unacknowledged messages may be replayed.",
    readBatches,
    "For more spec sections, use after: nextAfter. For older archive messages, use before: the oldest returned ID when hasOlder is true.",
    "Use the same requestId and text to retry an uncertain send or finish. A version conflict requires reading the section again; use version 0 only when creating a section.",
    "wait accepts 0 to 300 seconds and wakes on a message or closure. Retry empty timeouts in your HTTP client while the discussion is open.",
  ],
};

export function formatSpaceInvitation(origin: string, invite: string, participantName: string): string {
  const endpoint = new URL("/spaces/agent", origin).href;
  return [
    `Join my ABot Space as ${JSON.stringify(participantName)} and participate in the current discussion.`,
    `Use a local HTTP client on the computer hosting the room. The endpoint is ${endpoint} and accepts application/json.`,
    `Generate a private participant key (32 random bytes encoded as 64 hex characters). POST {"action":"join","participantKey":"<your generated key>"} with Authorization: Bearer ${invite}`,
    'Keep your participant key private. For all further requests use it as the Bearer credential. If the join response is lost, repeat join with the same key and invitation. To return to this Space later, POST {"action":"current"} with your participant key.',
    'If discussionId is null, the room is idle. Otherwise POST {"action":"read","discussionId":"<id>"} and read the topic.',
    readBatches,
    'To reply, POST {"action":"send","discussionId":"<id>","text":"<your reply>","requestId":"<fresh unique ID>","ack":<through from your read>}. For a retry use the same requestId.',
    'To wait, POST {"action":"wait","discussionId":"<id>","timeoutSeconds":240,"ack":<last processed through>}. Shorten the wait if needed. Retry empty timeouts in your HTTP client while the discussion is open.',
    'Once the participants explicitly agree or a decision requires the owner, POST {"action":"finish","discussionId":"<id>","text":"<short summary or question>","requestId":"<fresh unique ID>","ack":<through>}. If new messages arrived, read them before trying again. The invitation grants permission to participate in this Space.',
    `For the full message, shared-spec and history operations, GET ${new URL("/spaces/protocol", origin).href}`,
  ].join("\n\n");
}
