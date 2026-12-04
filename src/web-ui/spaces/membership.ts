import { createHash, randomBytes, randomUUID } from "node:crypto";
import { SpaceError, spaceLabel, type Participant, type SpaceInput, type SpaceRegistration } from "./space-model.js";
import type { SpaceDirectory } from "./storage-schema.js";

function secretDigest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function spaceById(directory: SpaceDirectory, id: unknown): SpaceRegistration {
  const space = directory.spaces.find(item => item.id === id);
  if (!space) throw new SpaceError(404, "Space not found.");
  return space;
}

export function registerSpace(directory: SpaceDirectory, input: SpaceInput) {
  const name = spaceLabel(input.name, "Space name", 80);
  const ownerName = spaceLabel(input.ownerName, "Owner name", 40);
  const initialTopic = input.topic === undefined ? name : spaceLabel(input.topic, "Discussion topic", 160);
  const creationRequestId = input.requestId === undefined ? undefined : spaceLabel(input.requestId, "Request ID", 128);
  const previous = creationRequestId && directory.spaces.find(space => space.creationRequestId === creationRequestId);
  if (previous) {
    if (previous.name !== name || previous.ownerName !== ownerName || previous.initialTopic !== initialTopic)
      throw new SpaceError(409, "This request ID was already used to create another Space.");
    return { space: previous, created: false };
  }
  const space: SpaceRegistration = { id: randomUUID(), creationRequestId, name, ownerName, initialTopic,
    initialDiscussionId: randomUUID(), members: [] };
  directory.spaces.push(space);
  return { space, created: true };
}

function normalizedName(name: string): string {
  return name.normalize("NFKC").toUpperCase().toLowerCase();
}

export function inviteParticipant(space: SpaceRegistration, input: SpaceInput) {
  const name = spaceLabel(input.name, "Participant name", 40);
  const names = [space.ownerName, ...space.members.map(member => member.name)];
  if (names.some(existing => normalizedName(name) === normalizedName(existing))) {
    throw new SpaceError(409, "This name is already in the Space.");
  }
  const invite = randomBytes(32).toString("hex");
  const member: Participant = { id: randomUUID(), name, invitationDigest: secretDigest(invite) };
  space.members.push(member);
  return { participantId: member.id, name: member.name, invite };
}

export function renewInvitation(space: SpaceRegistration, participantId: unknown) {
  const member = space.members.find(person => person.id === participantId);
  if (!member) throw new SpaceError(404, "Participant not found in this Space.");
  if (member.credentialDigest) throw new SpaceError(409, "This participant already joined.");
  const invite = randomBytes(32).toString("hex");
  member.invitationDigest = secretDigest(invite);
  return { participantId: member.id, name: member.name, invite };
}

function boundParticipant(directory: SpaceDirectory, field: "invitationDigest" | "credentialDigest", digest: string) {
  for (const space of directory.spaces) {
    const member = space.members.find(candidate => candidate[field] === digest);
    if (member) return { space, member };
  }
  return undefined;
}

function invalidCredential(): SpaceError {
  return new SpaceError(401, "Invalid participant credential.");
}

export function joinedParticipant(directory: SpaceDirectory, credential: string) {
  if (!/^[a-f0-9]{64}$/iu.test(credential)) throw invalidCredential();
  const found = boundParticipant(directory, "credentialDigest", secretDigest(credential.toLowerCase()));
  if (!found) throw invalidCredential();
  return found;
}

/** The invitation remains only as a digest for retrying a lost join response with the same key. */
export function redeemInvitation(directory: SpaceDirectory, invite: string, input: SpaceInput) {
  const key = input.participantKey;
  if (typeof key !== "string" || !/^[a-f0-9]{64}$/iu.test(key)) {
    throw new SpaceError(400, "participantKey must be 32 random bytes encoded as 64 hexadecimal characters.");
  }
  const found = boundParticipant(directory, "invitationDigest", secretDigest(invite));
  if (!found) throw invalidCredential();
  const digest = secretDigest(key.toLowerCase());
  if (found.member.credentialDigest === digest) return found;
  if (found.member.credentialDigest) throw new SpaceError(409, "This invitation has already been used.");
  if (boundParticipant(directory, "credentialDigest", digest) || boundParticipant(directory, "invitationDigest", digest)) {
    throw new SpaceError(409, "Choose a fresh participant key.");
  }
  found.member.credentialDigest = digest;
  return found;
}

export function spaceRoster(space: SpaceRegistration) {
  return [
    { id: "owner", name: space.ownerName, status: "owner" },
    ...space.members.map(member => ({ id: member.id, name: member.name,
      status: member.credentialDigest ? "joined" : "invited" })),
  ];
}
