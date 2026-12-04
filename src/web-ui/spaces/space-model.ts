export type SpaceInput = Record<string, unknown>;

export class SpaceError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface Participant {
  id: string;
  name: string;
  invitationDigest: string;
  credentialDigest?: string;
}

export interface SpaceRegistration {
  id: string;
  creationRequestId?: string;
  name: string;
  ownerName: string;
  initialDiscussionId: string;
  initialTopic: string;
  members: Participant[];
}

export interface SpaceMessage {
  id: number;
  author: string;
  memberId: string;
  text: string;
  createdAt: string;
  requestId?: string;
  finish?: true;
}

export interface Discussion {
  id: string;
  title: string;
  endedAt: string | null;
  messages: SpaceMessage[];
  cursors: Record<string, { acked: number; offered: number }>;
}

export interface HistoryEntry {
  id: string;
  title: string;
  endedAt: string;
  participants: string[];
  messageCount: number;
}

export interface SpecSection {
  key: string;
  version: number;
  author: string;
  text: string;
  updatedAt: string;
}

export interface SpaceContents {
  version: 1;
  active: Discussion | null;
  history: HistoryEntry[];
  sections: SpecSection[];
}

export type SpaceActor = { id: string; name: string; owner: boolean };

export function spaceText(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new SpaceError(400, `${label} must contain 1 to ${max} characters.`);
  }
  return value.trim();
}

export function spaceLabel(value: unknown, label: string, max: number): string {
  const text = spaceText(value, label, max);
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(text)) {
    throw new SpaceError(400, `${label} must fit on a single line.`);
  }
  return text;
}

export function spaceNumber(value: unknown, label: string, min = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new SpaceError(400, `Invalid ${label}.`);
  }
  return value;
}

export function spacePage(value: unknown, fallback: number, min = 0): number {
  return value === undefined ? fallback : spaceNumber(value, "page cursor", min);
}

export function emptyDiscussion(id: string, title: string): Discussion {
  return { id, title, endedAt: null, messages: [], cursors: {} };
}

export function publicMessage({ id, author, text, createdAt }: SpaceMessage) {
  return { id, author, text, createdAt };
}
