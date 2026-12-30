import { isPlainObject } from "../../structured-output/format-contract.js";

export type LlamaTemplateReasoning = {
  kind: "levels" | "toggle" | "unsupported";
  levels: readonly string[];
  canDisableThinking: boolean;
};

const maxTemplateChars = 256 * 1024;
const maxTokens = 32_768;
const maxLevels = 64;
const levelName = /^[a-z][a-z0-9_-]{0,31}$/u;

// Only inspect Jinja code. Comments, literal output and strings (including
// delimiters inside them) cannot declare a reasoning control.
function templateBlocks(template: string): string[][] | undefined {
  if (!template || template.length > maxTemplateChars) return undefined;
  const opening = /\{([#{%])[-+]?/gu;
  const token = /\s+|'(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*"|[a-zA-Z_]\w*|\d+(?:\.\d+)?|==|!=|[^'"]/uy;
  const blocks: string[][] = [];
  let remaining = maxTokens;
  for (let match; (match = opening.exec(template));) {
    if (match[1] === "#") {
      const end = template.indexOf("#}", opening.lastIndex);
      if (end < 0) return undefined;
      opening.lastIndex = end + 2;
      continue;
    }
    const end = match[1] === "%" ? "%}" : "}}";
    const words: string[] = [];
    token.lastIndex = opening.lastIndex;
    while (!template.startsWith(end, token.lastIndex)) {
      const value = token.exec(template)?.[0];
      if (!value || --remaining < 0) return undefined;
      if (!/^\s/u.test(value)) words.push(value);
    }
    opening.lastIndex = token.lastIndex + 2;
    if (words.at(-1) === "-" || words.at(-1) === "+") words.pop();
    if (!words.length || ["raw", "include", "import", "from", "extends"].includes(words[0]!)) return undefined;
    blocks.push(words);
  }
  return blocks.length ? blocks : undefined;
}

function literalMap(words: string[]): string[] | undefined {
  if (words[0] !== "{" || words.at(-1) !== "}") return undefined;
  const keys = new Set<string>();
  for (let i = 1; i < words.length - 1; i += 4) {
    const key = words[i]!.slice(1, -1);
    if (!/^['"]/u.test(words[i]!) || !levelName.test(key) || keys.has(key)) return undefined;
    if (words[i + 1] !== ":" || !/^(?:\d+(?:\.\d+)?|['"].*['"])$/u.test(words[i + 2] ?? "")) return undefined;
    if (i + 3 < words.length - 1 && words[i + 3] !== ",") return undefined;
    keys.add(key);
    if (keys.size > maxLevels) return undefined;
  }
  return keys.size ? [...keys] : undefined;
}

function effortAlias(words: string[], aliases: Set<string>): boolean {
  if (!aliases.has(words[0]!)) return false;
  if (words.length === 1) return true;
  if (words[1] === "if") return words[2] === words[0] && words[3] === "is" && words[4] === "defined";
  if (words[1] !== "|") return false;
  if (words[2] === "trim") return words.length === 3;
  return words[2] === "default" && words[3] === "(" && words.at(-1) === ")";
}

function usesThinkingSwitch(words: string[], index: number): boolean {
  let previous = index - 1;
  while (words[previous] === "(") previous--;
  if (!["if", "elif", "not", "and", "or"].includes(words[previous]!)) return false;
  const next = words[index + 1];
  if (!next || ["and", "or", ")", "else"].includes(next)) return true;
  if (!["is", "==", "!="].includes(next)) return false;
  const offset = words[index + 2] === "not" ? 3 : 2;
  return ["false", "true", "False", "True"].includes(words[index + offset]!);
}

// For a graded template, Off would also send the literal effort "none".
// A separate switch does not establish that this value is accepted.
function graded(levels: readonly string[]): LlamaTemplateReasoning | undefined {
  if (!levels.some(level => level !== "none")) return undefined;
  return { kind: "levels", levels, canDisableThinking: levels.includes("none") };
}

function binary(): LlamaTemplateReasoning {
  return { kind: "toggle", levels: [], canDisableThinking: true };
}

function mentionsInput(words: string[], name: string): boolean {
  return words.some((word, i) => word === name ||
    (words[i - 1] === "[" && (word === "'" + name + "'" || word === '"' + name + '"')));
}

/** Recognize only direct switch tests and literal maps actually indexed by
 * the effort input or a simple alias. Rendering a free-form value tells us
 * nothing about the level vocabulary accepted by the model. */
export function reasoningFromTemplate(template: string): LlamaTemplateReasoning | undefined {
  const blocks = templateBlocks(template);
  if (!blocks) return undefined;
  const maps = new Map<string, string[]>();
  const aliases = new Set(["reasoning_effort"]);
  let levels: string[] | undefined;
  let toggle = false, mentionsEffort = false, mentionsSwitch = false, usesMessages = false;
  for (const words of blocks) {
    usesMessages ||= words.includes("messages");
    const effortInput = mentionsInput(words, "reasoning_effort");
    const switchInput = mentionsInput(words, "enable_thinking");
    if (words[0] === "macro" && (effortInput || switchInput)) return undefined;
    mentionsEffort ||= effortInput;
    mentionsSwitch ||= switchInput;
    for (let i = 0; i < words.length; i++) {
      const name = words[i]!;
      if (name === "enable_thinking" && usesThinkingSwitch(words, i)) toggle = true;
      if (words[i - 1] === "." || words[i + 1] !== "[" || words[i + 3] !== "]") continue;
      const keys = maps.get(name);
      if (!keys || !aliases.has(words[i + 2]!)) continue;
      if (levels && levels !== keys) return undefined;
      levels = keys;
    }
    if (words[0] !== "set" || words[2] !== "=") continue;
    const name = words[1]!, value = words.slice(3);
    if (name === "enable_thinking" && value[0] !== name) return undefined;
    if (effortAlias(value, aliases)) aliases.add(name);
    else aliases.delete(name);
    const keys = literalMap(value);
    if (keys) maps.set(name, keys);
    else maps.delete(name);
  }
  if (levels) return graded(levels);
  if (mentionsEffort) return undefined;
  if (toggle) return binary();
  if (!usesMessages || mentionsSwitch) return undefined;
  return { kind: "unsupported", levels: [], canDisableThinking: false };
}

function nativeLevels(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > maxLevels) return undefined;
  const levels = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !levelName.test(item)) return undefined;
    levels.add(item);
  }
  return [...levels];
}

export function reasoningFromProps(props: unknown): LlamaTemplateReasoning | undefined {
  if (!isPlainObject(props)) return undefined;
  const template = typeof props.chat_template === "string" ? reasoningFromTemplate(props.chat_template) : undefined;
  const caps = props.chat_template_caps;
  if (!isPlainObject(caps)) return template;
  const rejected = nativeLevels(caps.reasoning_effort_rejected ?? []);
  const accepted = nativeLevels(caps.reasoning_effort_levels ?? []);
  if (!accepted || !rejected) return undefined;
  if (caps.supports_reasoning_effort === false && (accepted.length || template?.kind === "levels")) return undefined;
  const levels = (accepted.length ? accepted : template?.levels ?? []).filter(level => !rejected.includes(level));
  // Native probes can omit "none" from their tested vocabulary. Only a
  // concrete template key may add it, never a generic on/off switch.
  if (template?.levels.includes("none") && !rejected.includes("none") && !levels.includes("none")) levels.unshift("none");
  if (levels.length) return graded(levels);
  if (caps.supports_reasoning_effort === true || accepted.length || template?.kind === "levels") return undefined;
  return template;
}
