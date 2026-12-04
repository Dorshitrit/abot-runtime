export type RuntimeSkillCatalog = Readonly<{
  skills: Readonly<Record<string, string>>;
  actionSkills: Readonly<Record<string, readonly string[]>>;
}>;

export type SkillsContextProvider = {
  getActionContext: (action: string) => Promise<string>;
};

const EMPTY_CATALOG: RuntimeSkillCatalog = Object.freeze({
  skills: Object.freeze({}),
  actionSkills: Object.freeze({}),
});

const ACTION_CONTEXT_SECTION_HEADER = "### Tool instructions — already provided";
const ACTION_CONTEXT_SECTION_SEPARATOR = "\n\n";

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}

/** Joins per-skill sections in the exact form this module composes. */
export function joinActionContextSections(sections: readonly string[]): string {
  return sections.join(ACTION_CONTEXT_SECTION_SEPARATOR);
}

/**
 * Splits a composed action context back into its per-skill sections so a
 * prompt can show a skill shared by several capabilities once. Text this
 * module did not compose stays one unchanged section.
 */
export function splitActionContextSections(context: string): readonly string[] {
  if (context.length === 0) return Object.freeze([]);
  const sectionStart = `${ACTION_CONTEXT_SECTION_HEADER}\n`;
  if (!context.startsWith(sectionStart)) return Object.freeze([context]);
  const [first, ...rest] = context.split(
    `${ACTION_CONTEXT_SECTION_SEPARATOR}${sectionStart}`,
  );
  return Object.freeze([first!, ...rest.map((body) => `${sectionStart}${body}`)]);
}

function buildActionContext(
  skillNames: readonly string[],
  skills: Readonly<Record<string, string>>,
): string {
  const sections: string[] = [];
  for (const skillName of unique(skillNames)) {
    const content = skills[skillName]?.trim();
    if (!content) {
      continue;
    }
    sections.push(`${ACTION_CONTEXT_SECTION_HEADER}\n${content}`);
  }
  return joinActionContextSections(sections);
}

/**
 * Projects plugin-authored action mappings into model context. This layer
 * classifies no capability and carries no tool-specific policy.
 */
export function createSkillsContextProvider(
  catalog: RuntimeSkillCatalog = EMPTY_CATALOG,
): SkillsContextProvider {
  return {
    getActionContext: (action: string) =>
      Promise.resolve(
        buildActionContext(catalog.actionSkills[action] ?? [], catalog.skills),
      ),
  };
}
