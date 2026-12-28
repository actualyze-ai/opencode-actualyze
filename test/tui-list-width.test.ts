import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  cellText,
  fitText,
  padText,
  sanitizeInline,
  sliceColumns,
  textWidth,
} from "../src/tui-list";

const SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The graphemes of `value`, as the terminal groups them. */
function graphemes(value: string): string[] {
  return Array.from(SEGMENTER.segment(value), ({ segment }) => segment);
}

// Characters that join the grapheme next to them: joiners, combining and
// spacing marks and a variation selector join the one before, and a
// prepended concatenation mark (U+0600) joins the one after.
const extenders = fc.array(
  fc.constantFrom("\u200d", "\u200c", "\u093e", "\u0301", "\ufe0f", "\u0600"),
  { minLength: 1, maxLength: 3 },
);

// Server-supplied names can hold any code point, so the cell helpers are
// checked over arbitrary text, printable graphemes (wide CJK, emoji
// sequences, combining marks) and characters chosen to break a line.
const core = fc.oneof(
  fc.string({ unit: "binary", maxLength: 30 }),
  fc.string({ unit: "grapheme", maxLength: 15 }),
  fc
    .array(
      fc.constantFrom(
        "a",
        " ",
        "界",
        "👍🏽",
        "👨‍👩‍👧",
        "🇯🇵",
        "e\u0301",
        "\u0301",
        "\ufe0f",
        "\u200d",
        "\u0600",
        "\u093e",
        "\t",
        "\n",
        "\u0085",
        "\u2028",
        "\u2029",
        "\u202e",
        "\u2066",
        "\u0000",
        "…",
      ),
      { maxLength: 20 },
    )
    .map((parts) => parts.join("")),
);

// Half the samples start or end with characters that join a neighbor.
const text = fc.oneof(
  core,
  fc
    .tuple(fc.option(extenders), core, fc.option(extenders))
    .map(
      ([lead, middle, trail]) =>
        (lead ?? []).join("") + middle + (trail ?? []).join(""),
    ),
);

const BREAKING = /[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]/u;

describe("text cell widths", () => {
  it("should leave no controls, line breaks or bidi controls after sanitizing", async () => {
    await fc.assert(
      fc.property(text, (value) => {
        expect(sanitizeInline(value)).not.toMatch(BREAKING);
      }),
      { numRuns: 300 },
    );
  });

  it("should keep a cell's text apart from a space on either side", async () => {
    await fc.assert(
      fc.property(text, (value) => {
        const cell = cellText(value);
        expect(sanitizeInline(value)).toContain(cell);
        expect(graphemes(` ${cell}`)[0]).toBe(" ");
        expect(graphemes(`${cell} `).at(-1)).toBe(" ");
      }),
      { numRuns: 300 },
    );
  });

  it("should slice a prefix that fits the columns", async () => {
    await fc.assert(
      fc.property(text, fc.nat({ max: 40 }), (value, columns) => {
        const slice = sliceColumns(value, columns);
        expect(value.startsWith(slice)).toBe(true);
        expect(textWidth(slice)).toBeLessThanOrEqual(columns);
      }),
      { numRuns: 300 },
    );
  });

  it("should fit text within the whole columns and keep text that already fits", async () => {
    await fc.assert(
      fc.property(
        text,
        fc.double({ min: -5, max: 40, noNaN: true }),
        (value, columns) => {
          const width = Math.max(0, Math.floor(columns));
          const cell = fitText(value, columns);
          expect(textWidth(cell)).toBeLessThanOrEqual(width);
          const safe = cellText(value);
          if (width > 0 && textWidth(safe) <= width) expect(cell).toBe(safe);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("should pad a cell to exactly the whole columns on either side", async () => {
    await fc.assert(
      fc.property(
        text,
        fc.double({ min: 1, max: 40, noNaN: true }),
        fc.constantFrom("left" as const, "right" as const),
        (value, columns, align) => {
          expect(textWidth(padText(value, columns, align))).toBe(
            Math.floor(columns),
          );
        },
      ),
      { numRuns: 300 },
    );
  });

  describe("when a name starts or ends with a joining character", () => {
    it("should drop a leading joiner and spacing mark that would join the padding", () => {
      expect(padText("\u200d\u093e", 2, "right")).toBe("  ");
      expect(padText("\u200d\u093e", 2, "left")).toBe("  ");
    });

    it("should drop a trailing prepended mark that would join the padding", () => {
      expect(padText("\u0600", 2)).toBe("  ");
    });

    it("should keep the rest of a name after a leading combining mark", () => {
      expect(padText("\u0301abc", 5)).toBe("abc  ");
      expect(padText("\u0301abc", 5, "right")).toBe("  abc");
    });

    it("should drop a long run of joining characters at either end", () => {
      expect(cellText("\u0301".repeat(4000) + "a")).toBe("a");
      expect(cellText("a" + "\u0600".repeat(4000))).toBe("a");
    });
  });

  it.each([
    ["an ASCII name", "llama-3.1-8b-instruct"],
    ["a Devanagari conjunct", "क्षत्रिय"],
    ["an emoji ZWJ sequence", "👨‍👩‍👧"],
    ["combining marks inside and at the end of a word", "e\u0301clair\u0301"],
    ["a flag", "🇯🇵"],
  ])("should keep %s whole in a cell", (_, name) => {
    expect(cellText(name)).toBe(name);
  });
});
