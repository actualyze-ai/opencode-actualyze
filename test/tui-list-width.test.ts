import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  fitText,
  padText,
  sanitizeInline,
  sliceColumns,
  textWidth,
} from "../src/tui-list";

// Server-supplied names can hold any code point, so the cell helpers are
// checked over arbitrary text, printable graphemes (wide CJK, emoji
// sequences, combining marks) and characters chosen to break a line.
const text = fc.oneof(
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

const BREAKING = /[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]/u;

describe("text cell widths", () => {
  it("should leave no controls, line breaks or bidi controls after sanitizing", () => {
    fc.assert(
      fc.property(text, (value) => {
        expect(sanitizeInline(value)).not.toMatch(BREAKING);
      }),
      { numRuns: 300 },
    );
  });

  it("should slice a prefix that fits the columns", () => {
    fc.assert(
      fc.property(text, fc.nat({ max: 40 }), (value, columns) => {
        const slice = sliceColumns(value, columns);
        expect(value.startsWith(slice)).toBe(true);
        expect(textWidth(slice)).toBeLessThanOrEqual(columns);
      }),
      { numRuns: 300 },
    );
  });

  it("should fit text within the whole columns and keep text that already fits", () => {
    fc.assert(
      fc.property(
        text,
        fc.double({ min: -5, max: 40, noNaN: true }),
        (value, columns) => {
          const width = Math.max(0, Math.floor(columns));
          const cell = fitText(value, columns);
          expect(textWidth(cell)).toBeLessThanOrEqual(width);
          const safe = sanitizeInline(value);
          if (width > 0 && textWidth(safe) <= width) expect(cell).toBe(safe);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("should pad a cell to exactly the whole columns on either side", () => {
    fc.assert(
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
});
