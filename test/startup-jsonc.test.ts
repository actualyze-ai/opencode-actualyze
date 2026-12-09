import fc from "fast-check";
import { parse, type ParseError } from "jsonc-parser";
import { describe, expect, it } from "vitest";
import { parseJsonc } from "../src/startup";

// OpenCode 2.4.6 parses configuration text with jsonc-parser 3.3.1, passing
// `allowTrailingComma` and rejecting any document with a parse error.
// `parseJsonc` must accept only a subset of that and give the same value.
function reference(text: string): { value: unknown; errors: ParseError[] } {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  return { value, errors };
}

/**
 * An accepted text parses without jsonc-parser errors to the same value,
 * and a definite failure is one jsonc-parser reports too. `parseJsonc`
 * reports failures in its result, so a throw also fails the property.
 */
function agreesWithReference(text: string): void {
  const result = parseJsonc(text);
  const ref = reference(text);
  if (result.ok) {
    expect(ref.errors).toEqual([]);
    expect(result.value).toStrictEqual(ref.value);
  } else if (result.definite) {
    expect(ref.errors.length).toBeGreaterThan(0);
  }
}

// ── Generators ──────────────────────────────────────────────────────────

const commentText = (forbidden: RegExp): fc.Arbitrary<string> =>
  fc
    .string({
      unit: fc.oneof(
        fc.constantFrom("a", " ", "*", "/", '"', ",", "{", "]", "\t"),
        fc.string({ unit: "binary", minLength: 1, maxLength: 1 }),
      ),
      maxLength: 8,
    })
    .filter((body) => !forbidden.test(body));

/** Whitespace and comments `parseJsonc` documents as accepted. */
const trivia: fc.Arbitrary<string> = fc
  .array(
    fc.oneof(
      fc.constantFrom(" ", "\t", "\n", "\r", "\r\n"),
      commentText(/[\n\r\u2028\u2029]/).map((body) => `//${body}\n`),
      commentText(/\*\/|[\u2028\u2029]/).map((body) => `/*${body}*/`),
    ),
    { maxLength: 3 },
  )
  .map((parts) => parts.join(""));

function hasProtoKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasProtoKey);
  if (value !== null && typeof value === "object") {
    return Object.entries(value).some(
      ([key, item]) => key === "__proto__" || hasProtoKey(item),
    );
  }
  return false;
}

const jsonValues = fc
  .jsonValue({ maxDepth: 4 })
  .filter((value) => !hasProtoKey(value));

/**
 * Serialize `value`, drawing the trivia between tokens and whether each
 * non-empty container ends with a trailing comma from `pick`.
 */
function serialize(
  value: unknown,
  pick: { trivia: () => string; comma: () => boolean },
): string {
  const t = pick.trivia;
  if (Array.isArray(value)) {
    if (value.length === 0) return `[${t()}]`;
    const items = value.map((item) => t() + serialize(item, pick) + t());
    return `[${items.join(",")}${pick.comma() ? `,${t()}` : ""}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return `{${t()}}`;
    const members = entries.map(
      ([key, item]) =>
        `${t()}${JSON.stringify(key)}${t()}:${t()}${serialize(item, pick)}${t()}`,
    );
    return `{${members.join(",")}${pick.comma() ? `,${t()}` : ""}}`;
  }
  return JSON.stringify(value);
}

/** A JSON value and a JSON-with-comments rendering of it. */
const documents = jsonValues.chain((value) =>
  fc
    .record({
      trivia: fc.infiniteStream(trivia),
      commas: fc.infiniteStream(fc.boolean()),
    })
    .map(({ trivia: stream, commas }) => {
      const pieces = stream[Symbol.iterator]();
      const flags = commas[Symbol.iterator]();
      const pick = {
        trivia: () => pieces.next().value as string,
        comma: () => flags.next().value as boolean,
      };
      const text = pick.trivia() + serialize(value, pick) + pick.trivia();
      return { value, text };
    }),
);

/** Fragments that break or bend the grammar when inserted anywhere. */
const fragments = fc.constantFrom(
  "/*",
  "*/",
  "//",
  ",",
  ",,",
  '"',
  "'",
  ":",
  "{",
  "}",
  "[",
  "]",
  "\\",
  "\\u12",
  "\\u2028",
  "\u0000",
  "\u001f",
  "\u007f",
  "\u000b",
  "\u000c",
  "\u0085",
  "\u00a0",
  "\u2028",
  "\u2029",
  "\ufeff",
  "\r",
  "\n",
  "-",
  "+",
  "0",
  "01",
  ".5",
  "1.",
  "1e",
  "1e999",
  "-1e999",
  "tru",
  "nul",
  "NaN",
  "Infinity",
  '"__proto__"',
  '"__proto__":1',
);

type Mutation =
  | { kind: "truncate"; at: number }
  | { kind: "insert"; at: number; fragment: string }
  | { kind: "delete"; at: number; count: number };

const mutation: fc.Arbitrary<Mutation> = fc.oneof(
  fc.record({ kind: fc.constant("truncate" as const), at: fc.nat() }),
  fc.record({
    kind: fc.constant("insert" as const),
    at: fc.nat(),
    fragment: fragments,
  }),
  fc.record({
    kind: fc.constant("delete" as const),
    at: fc.nat(),
    count: fc.integer({ min: 1, max: 3 }),
  }),
);

function mutate(text: string, change: Mutation): string {
  const at = text.length === 0 ? 0 : change.at % (text.length + 1);
  switch (change.kind) {
    case "truncate":
      return text.slice(0, at);
    case "insert":
      return text.slice(0, at) + change.fragment + text.slice(at);
    case "delete":
      return text.slice(0, at) + text.slice(at + change.count);
  }
}

const mutatedDocuments = fc
  .tuple(documents, fc.array(mutation, { minLength: 1, maxLength: 3 }))
  .map(([{ text }, changes]) => changes.reduce(mutate, text));

/** Arrays and objects nested around the 256-level limit. */
const deepDocuments = fc
  .record({
    depth: fc.integer({ min: 250, max: 262 }),
    objects: fc.boolean(),
    comma: fc.boolean(),
    leaf: fc.constantFrom("", "1", "null", '"x"'),
  })
  .map(({ depth, objects, comma, leaf }) => {
    const open = objects ? '{"k":' : "[";
    const close = objects ? (comma ? ",}" : "}") : comma ? ",]" : "]";
    // An object needs a value at the innermost level.
    const inner = objects ? leaf || "{}" : leaf;
    return open.repeat(depth) + inner + close.repeat(depth);
  });

/** Strings drawn from JSON's structural tokens and the fragments above. */
const tokenSoup = fc
  .array(
    fc.oneof(
      fragments,
      fc.constantFrom(" ", "true", "false", "null", '"a"', "12", "-0.5e+3"),
    ),
    { maxLength: 20 },
  )
  .map((parts) => parts.join(""));

const anyText = fc.oneof(
  fc.string({ unit: "binary", maxLength: 40 }),
  fc.string({ unit: "binary-ascii", maxLength: 40 }),
);

// ── Properties ──────────────────────────────────────────────────────────

describe("parseJsonc against jsonc-parser", () => {
  it("should accept every JSON value written with comments, whitespace and trailing commas, and give that value", () => {
    fc.assert(
      fc.property(documents, ({ value, text }) => {
        // JSON.stringify writes -0 as 0, so compare with the round trip.
        expect(parseJsonc(text)).toStrictEqual({
          ok: true,
          value: JSON.parse(JSON.stringify(value)),
        });
        agreesWithReference(text);
      }),
      { numRuns: 300 },
    );
  });

  it("should agree with jsonc-parser on mutated documents", () => {
    fc.assert(fc.property(mutatedDocuments, agreesWithReference), {
      numRuns: 600,
    });
  });

  it("should agree with jsonc-parser on nesting around its depth limit", () => {
    fc.assert(fc.property(deepDocuments, agreesWithReference), {
      numRuns: 60,
    });
  });

  it("should agree with jsonc-parser on strings of JSON tokens", () => {
    fc.assert(fc.property(tokenSoup, agreesWithReference), { numRuns: 600 });
  });

  it("should agree with jsonc-parser on arbitrary strings", () => {
    fc.assert(fc.property(anyText, agreesWithReference), { numRuns: 400 });
  });
});
