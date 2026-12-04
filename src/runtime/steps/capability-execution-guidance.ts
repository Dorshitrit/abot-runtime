import {
  joinActionContextSections,
  splitActionContextSections,
} from "../context/skills-context.js";

export type CapabilityExecutionGuidanceEntry = Readonly<{
  slot: string;
  capabilityId: string;
  guidance: string;
}>;

type CapabilityExecutionGuidanceBlock = {
  recipientIndexes: readonly number[];
  sections: string[];
};

/**
 * Deduplicates guidance within this prompt projection. Each composed skill
 * section is shown once, in a block naming exactly the invocations it applies
 * to; guidance that is not a composed action context stays one section.
 */
export function buildBatchCapabilityExecutionGuidance<
  T extends CapabilityExecutionGuidanceEntry,
>(
  invocations: readonly T[],
  renderSingleInvocation: (invocation: T) => readonly string[],
): readonly string[] {
  const sectionsByInvocation = invocations.map(({ guidance }) =>
    splitActionContextSections(guidance),
  );
  const recipientsBySection = indexSectionRecipients(sectionsByInvocation);
  const blocks: CapabilityExecutionGuidanceBlock[] = [];
  const blocksByRecipients = new Map<string, CapabilityExecutionGuidanceBlock>();
  sectionsByInvocation.forEach((sections, index) => {
    if (sections.length === 0) {
      blocks.push({ recipientIndexes: [index], sections: [] });
      return;
    }
    for (const section of sections) {
      const recipientIndexes = recipientsBySection.get(section)!;
      const key = recipientIndexes.join(",");
      const existing = blocksByRecipients.get(key);
      if (existing) {
        appendUniqueSection(existing, section);
        continue;
      }
      const block = { recipientIndexes, sections: [section] };
      blocks.push(block);
      blocksByRecipients.set(key, block);
    }
  });
  return Object.freeze(
    blocks.flatMap((block) => {
      if (isSharedGuidanceBlock(block)) {
        return renderSharedGuidance(block, invocations);
      }
      const index = block.recipientIndexes[0]!;
      const invocation = invocations[index]!;
      if (holdsAllInvocationGuidance(block, sectionsByInvocation[index]!)) {
        return renderSingleInvocation(invocation);
      }
      return renderSingleInvocation({
        ...invocation,
        guidance: joinActionContextSections(block.sections),
      });
    }),
  );
}

function indexSectionRecipients(
  sectionsByInvocation: readonly (readonly string[])[],
): ReadonlyMap<string, readonly number[]> {
  const recipients = new Map<string, number[]>();
  sectionsByInvocation.forEach((sections, index) => {
    for (const section of sections) {
      const indexes = recipients.get(section) ?? [];
      if (indexes.at(-1) !== index) indexes.push(index);
      recipients.set(section, indexes);
    }
  });
  return recipients;
}

/** A later recipient revisits sections its block already holds. */
function appendUniqueSection(
  block: CapabilityExecutionGuidanceBlock,
  section: string,
): void {
  if (block.sections.includes(section)) return;
  block.sections.push(section);
}

function isSharedGuidanceBlock(block: CapabilityExecutionGuidanceBlock): boolean {
  return block.recipientIndexes.length > 1;
}

function holdsAllInvocationGuidance(
  block: CapabilityExecutionGuidanceBlock,
  invocationSections: readonly string[],
): boolean {
  return block.sections.length === new Set(invocationSections).size;
}

function renderSharedGuidance(
  block: CapabilityExecutionGuidanceBlock,
  invocations: readonly CapabilityExecutionGuidanceEntry[],
): readonly string[] {
  const recipients = block.recipientIndexes.map((index) => invocations[index]!);
  return [
    "### SHARED CAPABILITY EXECUTION GUIDANCE",
    `Applies only to: ${recipients.map(({ slot, capabilityId }) => `${slot} (${capabilityId})`).join(", ")}.`,
    joinActionContextSections(block.sections),
    "### END SHARED CAPABILITY EXECUTION GUIDANCE",
  ];
}
