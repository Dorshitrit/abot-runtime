import { describe, expect, test } from "vitest";
import { reasoningFromProps, reasoningFromTemplate } from "./template-reasoning.js";

const toggle = { kind: "toggle", levels: [], canDisableThinking: true };
const unsupported = { kind: "unsupported", levels: [], canDisableThinking: false };
const switchTemplate = "{%- if enable_thinking -%}on{%- endif -%}{{ messages }}";
const explicitMap = [
  "{%- set reasoning_effort = reasoning_effort | default('high', true) -%}",
  "{%- set scale = {'low': 8, 'medium': 32, 'high': 256, 'xhigh': 512} -%}",
  "{% if not (reasoning_effort is string and reasoning_effort in scale) %}",
  "{{ raise_exception('Unknown effort') }}{% endif %}",
  "{{ 'strength: ' ~ scale[reasoning_effort] }}",
].join("\n");
const aliasedMap = [
  '{% set choices = {"none": 0.0, "low": 0.2, "high": 0.9, "max": 0.99} %}',
  "{% set effort = reasoning_effort if reasoning_effort is defined and reasoning_effort is not none else 0.9 %}",
  "{% set key = effort | trim %}",
  "{% if key not in choices %}{{ raise_exception('Unknown effort') }}{% endif %}",
  "{% set amount = choices[key] %}{{ amount }}",
].join("\n");

describe("offline chat template evidence", () => {
  test.each([
    switchTemplate,
    "{% set enable_thinking = enable_thinking | default(false) %}{% if not enable_thinking %}off{% endif %}",
    "{% if enable_thinking is defined and enable_thinking is false %}off{% endif %}",
  ])("distinguishes an input switch from graded effort", template => {
    expect(reasoningFromTemplate(template)).toEqual(toggle);
  });

  test("reads only keys from a literal map indexed by the effort input", () => {
    expect(reasoningFromTemplate(explicitMap)).toEqual({
      kind: "levels", levels: ["low", "medium", "high", "xhigh"], canDisableThinking: false,
    });
    expect(reasoningFromTemplate(aliasedMap)).toEqual({
      kind: "levels", levels: ["none", "low", "high", "max"], canDisableThinking: true,
    });
  });

  test("ignores examples in comments, literal strings, and prose", () => {
    const template = "{# {% if enable_thinking %} #} reasoning_effort " +
      "{{ 'example }} {% if enable_thinking %}' }}{{ messages }}";
    expect(reasoningFromTemplate(template)).toEqual(unsupported);
  });

  test.each([
    "",
    "raw text",
    "{% if enable_thinking is defined %}present{% endif %}",
    "{% set enable_thinking = false %}" + switchTemplate,
    "{% macro render(enable_thinking) %}" + switchTemplate + "{% endmacro %}",
    "{{ render(enable_thinking) }}{{ messages }}",
    "{{ kwargs['reasoning_effort'] }}{{ messages }}",
    switchTemplate + "{{ reasoning_effort }}",
    switchTemplate + "{{ kwargs['reasoning_effort'] }}",
    "{% if reasoning_effort is not defined %}{% set reasoning_effort = 'medium' %}{% endif %}{{ reasoning_effort }}",
    "{% set scale = {'low': 0, 'high': 1} %}{{ scale[other] }}{{ reasoning_effort }}",
    "{% set scale = {'low': 1, 'high': dynamic} %}{{ scale[reasoning_effort] }}",
    "{% set scale = {'low': 0, 'low': 1} %}{{ scale[reasoning_effort] }}",
    "{% set key = reasoning_effort %}{% set key = other %}{% set scale = {'low': 1} %}{{ scale[key] }}",
    explicitMap + "{% set other = {'none': 0, 'minimal': 1} %}{{ other[reasoning_effort] }}",
    "{% raw %}" + switchTemplate + "{% endraw %}",
    "{{ messages }}{% include 'another.jinja' %}",
    "{{ messages }}{# unterminated",
    switchTemplate + "{{ 'unterminated }}",
    " ".repeat(256 * 1024) + switchTemplate,
    "{{ messages }}" + "{% set a=1 %}".repeat(8_192),
  ])("leaves ambiguous, partial or over-limit evidence unknown", template => {
    expect(reasoningFromTemplate(template)).toBeUndefined();
  });
});

describe("server template capabilities", () => {
  test("uses reported levels without assuming a disabled effort", () => {
    const chat_template_caps = {
      supports_reasoning_effort: true,
      reasoning_effort_levels: ["low", "medium", "high", "xhigh"],
      reasoning_effort_rejected: ["minimal", "max"],
    };
    expect(reasoningFromProps({ chat_template_caps })).toEqual({
      kind: "levels", levels: ["low", "medium", "high", "xhigh"], canDisableThinking: false,
    });
  });

  test("prioritizes native positives and excludes rejected levels without mutating the source", () => {
    const chat_template_caps = {
      reasoning_effort_levels: Object.freeze(["low", "high", "high"]),
      reasoning_effort_rejected: ["high"],
    };
    expect(reasoningFromProps({ chat_template_caps, chat_template: aliasedMap })).toEqual({
      kind: "levels", levels: ["none", "low"], canDisableThinking: true,
    });
    chat_template_caps.reasoning_effort_rejected.push("none");
    expect(reasoningFromProps({ chat_template_caps, chat_template: aliasedMap })).toEqual({
      kind: "levels", levels: ["low"], canDisableThinking: false,
    });
  });

  test("does not use a separate switch as evidence for a disabled effort value", () => {
    const chat_template_caps = { reasoning_effort_levels: ["low", "medium"], reasoning_effort_rejected: ["none"] };
    expect(reasoningFromTemplate(switchTemplate + explicitMap)?.canDisableThinking).toBe(false);
    expect(reasoningFromProps({ chat_template_caps, chat_template: switchTemplate + explicitMap })).toEqual({
      kind: "levels", levels: ["low", "medium"], canDisableThinking: false,
    });
  });

  test("negative effort capability alone does not determine thinking support", () => {
    const chat_template_caps = { supports_reasoning_effort: false, reasoning_effort_levels: [] };
    expect(reasoningFromProps({ chat_template_caps })).toBeUndefined();
    expect(reasoningFromProps({ chat_template_caps, chat_template: switchTemplate })).toEqual(toggle);
    expect(reasoningFromProps({ chat_template_caps, chat_template: "{{ messages }}" })).toEqual(unsupported);
  });

  test("falls back to offline evidence when native levels were not discovered", () => {
    expect(reasoningFromProps({ chat_template: aliasedMap, chat_template_caps: { supports_reasoning_effort: true } }))
      .toEqual(reasoningFromTemplate(aliasedMap));
    expect(reasoningFromProps({ chat_template: switchTemplate })).toEqual(toggle);
  });

  test.each([
    null, [], {}, { chat_template_caps: { supports_reasoning_effort: true } },
    { chat_template_caps: { reasoning_effort_levels: ["low", false] } },
    { chat_template_caps: { reasoning_effort_levels: ["low", "__proto__"] } },
    { chat_template_caps: { reasoning_effort_levels: ["high"], reasoning_effort_rejected: ["high"] } },
    { chat_template_caps: { reasoning_effort_levels: ["low"], supports_reasoning_effort: false } },
    { chat_template_caps: { supports_reasoning_effort: true }, chat_template: switchTemplate },
    { chat_template_caps: { supports_reasoning_effort: false }, chat_template: explicitMap },
    { chat_template_caps: { reasoning_effort_levels: Array(65).fill("low") } },
  ])("avoids inferring positive support from missing or contradictory data", props => {
    expect(reasoningFromProps(props)).toBeUndefined();
  });
});
