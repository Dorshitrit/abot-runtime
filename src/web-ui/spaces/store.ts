import { randomUUID } from "node:crypto";
import { archiveMessagesBefore, archiveSummary, listHistory, messagesBefore, readDiscussion, submitMessage } from "./discussion.js";
import { inviteParticipant, joinedParticipant, redeemInvitation, registerSpace, renewInvitation, spaceById, spaceRoster } from "./membership.js";
import { PrivateSpaceFiles } from "./private-data.js";
import { specGet, specList, specSet } from "./shared-spec.js";
import { emptyDiscussion, SpaceError, spaceLabel,
  type Discussion, type SpaceActor, type SpaceContents, type SpaceInput, type SpaceRegistration } from "./space-model.js";
import { isArchivedDiscussion, isSpaceContents, isSpaceDirectory, type SpaceDirectory } from "./storage-schema.js";

export { SpaceError } from "./space-model.js";

const directoryFile = "directory.json";
const emptyDirectory = (): SpaceDirectory => ({ version: 1, spaces: [] });
function missingData(): never { throw new SpaceError(500, "The stored discussion data is unavailable."); }
function roomFile(space: SpaceRegistration): string { return "space-" + space.id + ".json"; }
function archiveFile(space: SpaceRegistration, id: string): string { return "archive-" + space.id + "-" + id + ".json"; }
function header(discussion: Discussion) {
  return { id: discussion.id, title: discussion.title, endedAt: discussion.endedAt };
}

/** Installation-local Spaces belong to the Web UI and are independent of Runtime sessions. */
export class SpacesStore {
  private readonly files: PrivateSpaceFiles;
  constructor(rootDir: string) { this.files = new PrivateSpaceFiles(rootDir); }

  private directory() { return this.files.read(directoryFile, isSpaceDirectory, emptyDirectory); }
  private contents(space: SpaceRegistration) { return this.files.read(roomFile(space), isSpaceContents, missingData); }
  private update<T>(space: SpaceRegistration, fn: (data: SpaceContents) => T | Promise<T>) {
    return this.files.update(roomFile(space), isSpaceContents, missingData, fn);
  }

  private async create(input: SpaceInput) {
    return this.files.update(directoryFile, isSpaceDirectory, emptyDirectory, async directory => {
      const { space, created } = registerSpace(directory, input);
      if (created) {
        const data: SpaceContents = { version: 1, active: emptyDiscussion(space.initialDiscussionId, space.initialTopic),
          history: [], sections: [] };
        // Publish contents before the directory entry. A retry must preserve the existing discussion.
        await this.files.save(roomFile(space), JSON.stringify(data));
      }
      return { spaceId: space.id, discussionId: space.initialDiscussionId };
    });
  }

  private async list() {
    const { spaces } = await this.directory();
    const summaries = [];
    for (const space of spaces) {
      const room = await this.contents(space);
      summaries.push({ id: space.id, name: space.name, activeDiscussionId: room.active?.id ?? null });
    }
    return { spaces: summaries };
  }

  private sealedFile(space: SpaceRegistration, data: SpaceContents, id: unknown): string {
    const previous = data.history.find(item => item.id === id);
    if (!previous) throw new SpaceError(404, "Discussion not found in this Space.");
    return archiveFile(space, previous.id);
  }

  private async state(space: SpaceRegistration, input: SpaceInput) {
    const data = await this.contents(space);
    let selected = data.active;
    if (input.discussionId !== undefined && input.discussionId !== selected?.id) {
      selected = await this.files.read(this.sealedFile(space, data, input.discussionId), isArchivedDiscussion, missingData);
    }
    const page = selected ? messagesBefore(selected, input.before) : { messages: [], hasOlder: false };
    return { space: { id: space.id, name: space.name, ownerName: space.ownerName }, activeDiscussionId: data.active?.id ?? null,
      discussion: selected ? header(selected) : null, ...page, members: spaceRoster(space) };
  }

  private async post(space: SpaceRegistration, actor: SpaceActor, input: SpaceInput) {
    return this.update(space, async data => {
      const active = data.active;
      if (!active || active.id !== input.discussionId) {
        const previous = await this.files.read(this.sealedFile(space, data, input.discussionId), isArchivedDiscussion, missingData);
        return submitMessage(previous, actor, input); // only an exact previously accepted retry can succeed
      }
      const receipt = submitMessage(active, actor, input);
      if (!active.endedAt) return receipt;
      // Only the room index makes the sealed file visible; it commits after the transcript.
      await this.files.save(archiveFile(space, active.id), JSON.stringify(active));
      data.history.push(archiveSummary(active));
      data.active = null;
      return receipt;
    });
  }

  async owner(input: SpaceInput): Promise<Record<string, unknown>> {
    if (input.action === "list") return this.list();
    if (input.action === "create") return this.create(input);
    if (input.action === "invite") return this.files.update(directoryFile, isSpaceDirectory, emptyDirectory,
      directory => inviteParticipant(spaceById(directory, input.spaceId), input));
    if (input.action === "renew-invite") return this.files.update(directoryFile, isSpaceDirectory, emptyDirectory,
      directory => renewInvitation(spaceById(directory, input.spaceId), input.participantId));
    const space = spaceById(await this.directory(), input.spaceId);
    const actor = { id: "owner", name: space.ownerName, owner: true };
    switch (input.action) {
      case "state": return this.state(space, input);
      case "history": return listHistory((await this.contents(space)).history, input.before);
      case "start": return this.update(space, data => {
        if (data.active) throw new SpaceError(409, "The Space already has an active discussion.");
        data.active = emptyDiscussion(randomUUID(), spaceLabel(input.topic, "Discussion topic", 160));
        return { discussionId: data.active.id };
      });
      case "send": case "finish": return this.post(space, actor, input);
      case "spec-list": return specList((await this.contents(space)).sections, input.after);
      case "spec-get": return { ...specGet((await this.contents(space)).sections, input) };
      case "spec-set": return this.update(space, data => ({ ...specSet(data, actor, input) }));
      default: throw new SpaceError(400, "Unknown Space owner action.");
    }
  }

  private async join(input: SpaceInput, credential: string) {
    const bound = await this.files.update(directoryFile, isSpaceDirectory, emptyDirectory,
      directory => redeemInvitation(directory, credential, input));
    const room = await this.contents(bound.space);
    return { spaceId: bound.space.id, participantId: bound.member.id, name: bound.member.name,
      discussionId: room.active?.id ?? null };
  }

  private async read(space: SpaceRegistration, memberId: string, input: SpaceInput) {
    // Poll an atomic snapshot without taking a file lock when no delivery cursor changes.
    // Re-evaluate under the room lock before offering new messages or committing an ack.
    const observed = (await this.contents(space)).active;
    if (observed && observed.id === input.discussionId) {
      const before = observed.cursors[memberId];
      const acked = before?.acked ?? 0, offered = before?.offered ?? 0;
      const batch = readDiscussion(observed, memberId, input.ack);
      const after = observed.cursors[memberId];
      if (after.acked === acked && after.offered === offered) return batch;
    }
    return this.update(space, data => {
      if (data.active && data.active.id === input.discussionId) return readDiscussion(data.active, memberId, input.ack);
      const file = this.sealedFile(space, data, input.discussionId);
      return this.files.update(file, isArchivedDiscussion, missingData, archive => readDiscussion(archive, memberId, input.ack));
    });
  }

  async agent(input: SpaceInput, credential: string): Promise<Record<string, unknown>> {
    if (input.action === "join") return this.join(input, credential);
    const { space, member } = joinedParticipant(await this.directory(), credential);
    if (input.spaceId !== undefined && input.spaceId !== space.id) throw new SpaceError(403, "Credential belongs to another Space.");
    const actor = { id: member.id, name: member.name, owner: false };
    switch (input.action) {
      case "current": {
        const active = (await this.contents(space)).active;
        return { spaceId: space.id, participantId: member.id, discussionId: active?.id ?? null, topic: active?.title ?? null };
      }
      case "read": return { ...await this.read(space, member.id, input), spaceId: space.id, participantId: member.id };
      case "send": case "finish": return this.post(space, actor, input);
      case "spec-set": return this.update(space, data => ({ ...specSet(data, actor, input) }));
      case "archive": {
        const file = this.sealedFile(space, await this.contents(space), input.discussionId);
        const archived = await this.files.read(file, isArchivedDiscussion, missingData);
        return { discussionId: archived.id, topic: archived.title, discussion: header(archived),
          ...archiveMessagesBefore(archived, input.before), stopped: true };
      }
      case "spec-list": case "spec-get": {
        const data = await this.contents(space);
        if (!data.active || data.active.id !== input.discussionId) throw new SpaceError(409, "This discussion is not active.");
        if (input.action === "spec-list") return specList(data.sections, input.after);
        return { ...specGet(data.sections, input) };
      }
      default: throw new SpaceError(400, "Unknown Space participant action.");
    }
  }
}
