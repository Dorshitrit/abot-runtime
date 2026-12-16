export type EvidenceValuePath = readonly (string | number)[];

/** Preserve the exact reference list, including its order, within this evidence only. */
export function findReferenceListPath(
  source: unknown,
  expected: readonly unknown[],
): EvidenceValuePath | undefined {
  const expectedArray = JSON.stringify(expected);
  function visit(
    value: unknown,
    path: EvidenceValuePath,
  ): EvidenceValuePath | undefined {
    if (Array.isArray(value)) {
      if (value.length === expected.length && JSON.stringify(value) === expectedArray)
        return Object.freeze(path);
      for (let index = 0; index < value.length; index += 1) {
        const found = visit(value[index], [...path, index]);
        if (found) return found;
      }
      return undefined;
    }
    if (value !== null && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        const found = visit(child, [...path, key]);
        if (found) return found;
      }
    }
    return undefined;
  }
  return visit(source, []);
}
