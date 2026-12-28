import * as fc from "fast-check";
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
 * An accepted text parses without jsonc-parser errors to the same value.
 * A definite failure is one jsonc-parser reports too. `parseJsonc`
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

// `parseJsonc` rejects a raw U+2028 or U+2029 anywhere, strings included,
// and JSON.stringify leaves both unescaped.
const jsonValues = fc
  .jsonValue({ maxDepth: 4, stringUnit: "binary" })
  .filter(
    (value) =>
      !hasProtoKey(value) && !/[\u2028\u2029]/u.test(JSON.stringify(value)),
  );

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
      pieces: fc.iterator(trivia, { minLength: Number.POSITIVE_INFINITY }),
      flags: fc.iterator(fc.boolean(), { minLength: Number.POSITIVE_INFINITY }),
    })
    .map(({ pieces, flags }) => {
      const pick = {
        trivia: () => pieces.next().value as string,
        comma: () => flags.next().value as boolean,
      };
      const text = pick.trivia() + serialize(value, pick) + pick.trivia();
      return { value, text };
    }),
);

/** Four hex digits for `code`, each upper or lower case. */
const hexEscape = fc
  .tuple(
    fc.oneof(
      fc.integer({ min: 0, max: 0xffff }),
      // Surrogate halves, alone or in pairs.
      fc.integer({ min: 0xd800, max: 0xdfff }),
    ),
    fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
  )
  .map(
    ([code, upper]) =>
      "\\u" +
      Array.from(code.toString(16).padStart(4, "0"), (digit, index) =>
        upper[index] ? digit.toUpperCase() : digit,
      ).join(""),
  );

/** A JSON string literal mixing raw characters with every kind of escape. */
const stringLiterals = fc
  .array(
    fc.oneof(
      fc
        .string({ unit: "binary", minLength: 1, maxLength: 1 })
        // JSON forbids raw control characters, quotes and backslashes here,
        // and parseJsonc rejects U+2028 and U+2029 by design.
        .filter((ch) => ch >= " " && !/["\\\u2028\u2029]/u.test(ch)),
      fc.constantFrom('\\"', "\\\\", "\\/", "\\b", "\\f", "\\n", "\\r", "\\t"),
      hexEscape,
    ),
    { maxLength: 8 },
  )
  .map((parts) => `"${parts.join("")}"`);

const digits = (min: number, max: number): fc.Arbitrary<string> =>
  fc
    .array(fc.integer({ min: 0, max: 9 }), { minLength: min, maxLength: max })
    .map((list) => list.join(""));

/**
 * A JSON number literal: fixed edge cases, large integers and generated
 * literals. Generated exponents stay within ±280, so no generated literal
 * overflows to an infinite value, which `parseJsonc` rejects by design.
 */
const numberLiterals = fc.oneof(
  fc.constantFrom(
    "-0",
    "-0.0",
    "1E5",
    "1e+308",
    "5e-324",
    "-1.5e-7",
    "9007199254740993",
    "-9007199254740993",
  ),
  fc.bigInt({ min: 2n ** 53n, max: 10n ** 25n }).map(String),
  fc
    .record({
      sign: fc.constantFrom("", "-"),
      int: fc.oneof(
        fc.constant("0"),
        fc
          .tuple(fc.integer({ min: 1, max: 9 }), digits(0, 20))
          .map(([lead, rest]) => `${lead}${rest}`),
      ),
      frac: fc.option(digits(1, 20), { nil: undefined }),
      exp: fc.option(
        fc.record({
          e: fc.constantFrom("e", "E"),
          sign: fc.constantFrom("", "+", "-"),
          value: fc.integer({ min: 0, max: 280 }),
        }),
        { nil: undefined },
      ),
    })
    .map(
      ({ sign, int, frac, exp }) =>
        sign +
        int +
        (frac === undefined ? "" : `.${frac}`) +
        (exp === undefined ? "" : `${exp.e}${exp.sign}${exp.value}`),
    ),
);

/**
 * JSON text written token by token: escaped strings, number literals and
 * objects whose keys come from a tiny set, so a key often repeats with a
 * different value and the escaped `\u0061` collides with `a`.
 */
const literalDocuments = fc.letrec<{ value: string }>((tie) => ({
  value: fc.oneof(
    { maxDepth: 3, depthSize: "small", withCrossShrink: true },
    stringLiterals,
    numberLiterals,
    fc.constantFrom("true", "false", "null"),
    fc
      .tuple(fc.array(tie("value"), { maxLength: 4 }), fc.boolean())
      .map(([items, comma]) =>
        items.length === 0 ? "[]" : `[${items.join(", ")}${comma ? "," : ""}]`,
      ),
    fc
      .tuple(
        fc.array(
          fc.tuple(
            fc.constantFrom('"a"', '"b"', '"\\u0061"', '"A"', '""'),
            tie("value"),
          ),
          { maxLength: 5 },
        ),
        fc.boolean(),
      )
      .map(([pairs, comma]) =>
        pairs.length === 0
          ? "{}"
          : `{${pairs.map(([key, item]) => `${key}: ${item}`).join(", ")}${comma ? "," : ""}}`,
      ),
  ),
})).value;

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
  it("should preserve values in JSON with comments and trailing commas", async () => {
    await fc.assert(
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

  it("should accept escapes, duplicate keys and number literals with the reference value", async () => {
    await fc.assert(
      fc.property(literalDocuments, (text) => {
        expect(parseJsonc(text).ok).toBe(true);
        agreesWithReference(text);
      }),
      { numRuns: 300 },
    );
  });

  it.each([
    [String.raw`{"a":1,"\u0061":2}`, { a: 2 }],
    ["-0", -0],
    ["1e308", 1e308],
    ["9007199254740993", 9007199254740992],
  ])("should accept %s with the reference value", (text, expected) => {
    expect(parseJsonc(text)).toStrictEqual({ ok: true, value: expected });
    agreesWithReference(text);
  });

  // The root value is read at depth 0 and a value deeper than 256 fails,
  // so 256 nested arrays can hold a scalar and 257 cannot.
  it("should accept a scalar nested in 256 arrays", () => {
    const text = `${"[".repeat(256)}1${"]".repeat(256)}`;
    expect(parseJsonc(text).ok).toBe(true);
    agreesWithReference(text);
  });

  it("should reject a scalar nested in 257 arrays as not definite", () => {
    const text = `${"[".repeat(257)}1${"]".repeat(257)}`;
    expect(parseJsonc(text)).toStrictEqual({ ok: false, definite: false });
  });

  it("should agree with jsonc-parser on mutated documents", async () => {
    await fc.assert(fc.property(mutatedDocuments, agreesWithReference), {
      numRuns: 600,
    });
  });

  it("should agree with jsonc-parser on nesting around its depth limit", async () => {
    await fc.assert(fc.property(deepDocuments, agreesWithReference), {
      numRuns: 60,
    });
  });

  it("should agree with jsonc-parser on strings of JSON tokens", async () => {
    await fc.assert(fc.property(tokenSoup, agreesWithReference), {
      numRuns: 600,
    });
  });

  it("should agree with jsonc-parser on arbitrary strings", async () => {
    await fc.assert(fc.property(anyText, agreesWithReference), {
      numRuns: 400,
    });
  });
});
