import { addMessage } from "./discussion.js";
import { SpaceError, spaceLabel, spaceNumber, spacePage, spaceText,
  type SpaceActor, type SpaceContents, type SpaceInput, type SpecSection } from "./space-model.js";

export function specList(sections: SpecSection[], after: unknown) {
  const start = spacePage(after, 0);
  const page = sections.slice(start, start + 20);
  return {
    sections: page.map(({ key, version, author, updatedAt }) => ({ key, version, author, updatedAt })),
    nextAfter: start + page.length < sections.length ? start + page.length : null,
  };
}

export function specGet(sections: SpecSection[], input: SpaceInput): SpecSection {
  const key = spaceLabel(input.key, "Section key", 80);
  const section = sections.find(row => row.key === key);
  if (!section) throw new SpaceError(404, "Section not found.");
  return section;
}

export function specSet(contents: SpaceContents, actor: SpaceActor, input: SpaceInput) {
  const active = contents.active;
  if (!active || input.discussionId !== active.id) throw new SpaceError(409, "This discussion is not active.");
  const key = spaceLabel(input.key, "Section key", 80);
  const text = spaceText(input.text, "Section text", 2500);
  const version = spaceNumber(input.version, "expected section version");
  const at = contents.sections.findIndex(row => row.key === key);
  const current = contents.sections[at];
  if ((current?.version ?? 0) !== version) throw new SpaceError(409, "This section changed. Read its latest version.");
  if (current?.text === text) return current;
  const section: SpecSection = { key, version: version + 1, author: actor.name, text, updatedAt: new Date().toISOString() };
  if (at === -1) contents.sections.push(section);
  else contents.sections[at] = section;
  addMessage(active, actor, `Shared spec updated: ${key} (v${section.version}).`);
  return section;
}
