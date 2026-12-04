import type { Discussion, HistoryEntry, Participant, SpaceContents, SpaceMessage, SpaceRegistration, SpecSection } from "./space-model.js";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function uuid(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
}
function digest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}
function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function participant(value: unknown): value is Participant {
  return record(value) && uuid(value.id) && typeof value.name === "string" &&
    digest(value.invitationDigest) && (value.credentialDigest === undefined || digest(value.credentialDigest));
}
function registration(value: unknown): value is SpaceRegistration {
  return record(value) && uuid(value.id) && typeof value.name === "string" && typeof value.ownerName === "string" &&
    (value.creationRequestId === undefined || typeof value.creationRequestId === "string") &&
    uuid(value.initialDiscussionId) && typeof value.initialTopic === "string" &&
    Array.isArray(value.members) && value.members.every(participant);
}
export type SpaceDirectory = { version: 1; spaces: SpaceRegistration[] };
export function isSpaceDirectory(value: unknown): value is SpaceDirectory {
  return record(value) && value.version === 1 && Array.isArray(value.spaces) && value.spaces.every(registration);
}
function message(value: unknown, index: number): value is SpaceMessage {
  return record(value) && value.id === index + 1 && typeof value.memberId === "string" &&
    typeof value.author === "string" && typeof value.text === "string" && typeof value.createdAt === "string" &&
    (value.requestId === undefined || typeof value.requestId === "string") &&
    (value.finish === undefined || value.finish === true);
}
function cursor(value: unknown): boolean {
  return record(value) && integer(value.acked) && integer(value.offered) && value.acked <= value.offered;
}
export function isDiscussion(value: unknown): value is Discussion {
  return record(value) && uuid(value.id) && typeof value.title === "string" &&
    (value.endedAt === null || typeof value.endedAt === "string") &&
    Array.isArray(value.messages) && value.messages.every(message) && record(value.cursors) &&
    Object.entries(value.cursors).every(([key, entry]) => uuid(key) && cursor(entry));
}
export function isArchivedDiscussion(value: unknown): value is Discussion {
  return isDiscussion(value) && value.endedAt !== null;
}
function history(value: unknown): value is HistoryEntry {
  return record(value) && uuid(value.id) && typeof value.title === "string" && typeof value.endedAt === "string" &&
    Array.isArray(value.participants) && value.participants.every(name => typeof name === "string") && integer(value.messageCount);
}
function section(value: unknown): value is SpecSection {
  return record(value) && typeof value.key === "string" && integer(value.version) && value.version > 0 &&
    typeof value.author === "string" && typeof value.text === "string" && typeof value.updatedAt === "string";
}
export function isSpaceContents(value: unknown): value is SpaceContents {
  return record(value) && value.version === 1 && (value.active === null || (isDiscussion(value.active) && value.active.endedAt === null)) &&
    Array.isArray(value.history) && value.history.every(history) && Array.isArray(value.sections) && value.sections.every(section);
}
