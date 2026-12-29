import { describe, expect, it } from "vitest";
import type { AddressIssue } from "../src/base-url";
import {
  knownScalar,
  unknownCapability,
  unknownScalar,
  type CapabilityEvidence,
  type CatalogProviderRecord,
  type ProviderFailure,
  type ProviderFailureKind,
  type ScalarEvidence,
} from "../src/catalog-evidence";
import { PROBE_KEYS, UNUSABLE_BASE_URL } from "../src/constants";
import { toProbeKey } from "../src/probes/index";
import {
  capabilityCell,
  failureLabel,
  failureSentences,
  helpLines,
  modelDetailLines,
  modelEvidenceLines,
  helpLayout,
  modelSummaryLine,
  NBSP,
  needsAttention,
  providerDetailLines,
  providerEvidenceLines,
  providerStatus,
  relativeAge,
  wrapText,
  type Line,
} from "../src/tui-detail";
import { textWidth } from "../src/tui-list";
import {
  collectModelGroups,
  type ModelRow,
  type ProviderGroup,
} from "../src/tui-models";

const NOW = Date.parse("2026-10-11T08:10:00.000Z");
const AT = "2026-10-11T08:00:00.000Z";

const CONFIRMED: CapabilityEvidence = {
  state: "supported",
  source: "provider-probe",
  strength: "authoritative",
};
const ASSUMED: CapabilityEvidence = {
  state: "supported",
  source: "host-default",
  strength: "assumed",
};
const INFERRED: CapabilityEvidence = {
  state: "supported",
  source: "models.dev",
  strength: "inferred",
};
const UNSUPPORTED: CapabilityEvidence = {
  state: "unsupported",
  source: "provider-probe",
  strength: "authoritative",
};

function inputs(overrides: Partial<NonNullable<ModelRow["inputModalities"]>>) {
  return {
    text: unknownCapability(),
    image: unknownCapability(),
    pdf: unknownCapability(),
    audio: unknownCapability(),
    video: unknownCapability(),
    ...overrides,
  };
}

function model(overrides: Partial<ModelRow> = {}): ModelRow {
  return {
    id: "m-1",
    name: "Model One",
    enabled: true,
    type: "llm",
    context: 128_000,
    output: 16_000,
    flags: [],
    capabilities: {
      toolCall: unknownCapability(),
      reasoning: unknownCapability(),
      temperature: unknownCapability(),
    },
    inputModalities: inputs({}),
    ...overrides,
  };
}

function group(overrides: Partial<ProviderGroup> = {}): ProviderGroup {
  return {
    id: "orion",
    provider: "Orion",
    hasEvidence: true,
    endpoint: "https://orion.test",
    models: [model()],
    ...overrides,
  };
}

function record(
  overrides: Partial<CatalogProviderRecord> = {},
): CatalogProviderRecord {
  return {
    id: "orion",
    endpointOrigin: unknownScalar(),
    configuredProbe: unknownScalar(),
    resolvedProbe: unknownScalar(),
    lastGoodAt: AT,
    failure: null,
    modelListAttempt: "ready",
    probeAttempt: "complete",
    skippedModelIds: [],
    models: [],
    discovering: false,
    lastAttemptAt: AT,
    nextRefreshAt: null,
    held: false,
    credentialSource: "connection",
    credentialEpoch: 1,
    resultEpoch: 1,
    ...overrides,
  };
}

function failure(
  kind: ProviderFailureKind,
  httpStatus?: number,
): ProviderFailure {
  return { kind, at: AT, ...(httpStatus ? { httpStatus } : {}) };
}

const BLOCKING_ISSUE: AddressIssue = {
  kind: "blocking",
  summary: "GW_HOST is not set",
  advice: "Set GW_HOST.",
};
const POSSIBLE_ISSUE: AddressIssue = {
  kind: "possible",
  summary: "TENANT may not be set",
  advice: "Check TENANT too.",
};

/** Each line's text, joined, with trailing padding removed. */
function text(lines: readonly Line[]): string[] {
  return lines.map((line) =>
    line
      .map((segment) => segment.text)
      .join("")
      .trimEnd(),
  );
}

/** Every line joined by spaces with runs of spaces collapsed, for wrapped text. */
function flat(lines: readonly Line[]): string {
  return text(lines).join(" ").replace(/ +/g, " ");
}

/** The role of the first non-label segment on the line that contains `needle`. */
function roleOf(lines: readonly Line[], needle: string): string | undefined {
  const line = lines.find((item) =>
    item.some((segment) => segment.text.includes(needle)),
  );
  return line?.find((segment) => segment.text.includes(needle))?.role;
}

describe("failureLabel and failureSentences", () => {
  // Every v6 failure kind, with the header label and the detail headline it gets.
  const kinds: readonly [
    ProviderFailureKind,
    number | undefined,
    string,
    string,
    string,
  ][] = [
    ["unauthorized", 401, "▲ key rejected", "Key rejected (401)", "error"],
    ["forbidden", 403, "▲ access denied", "Access denied (403)", "error"],
    [
      "payment-required",
      402,
      "▲ budget blocked",
      "Budget or entitlement blocked (402)",
      "warn",
    ],
    [
      "rate-limited",
      429,
      "▲ rate limited",
      "Catalog rate limited (429)",
      "warn",
    ],
    [
      "not-found",
      404,
      "▲ no model list",
      "No model list at this endpoint (404)",
      "warn",
    ],
    ["server-error", 503, "▲ server error", "Server error (503)", "warn"],
    [
      "http-error",
      418,
      "▲ unexpected answer",
      "Unexpected answer (418)",
      "warn",
    ],
    [
      "unreachable",
      undefined,
      "▲ unreachable",
      "Can't reach https://orion.test",
      "warn",
    ],
    [
      "timeout",
      undefined,
      "▲ timed out",
      "https://orion.test did not answer in time",
      "warn",
    ],
    [
      "aborted",
      undefined,
      "▲ interrupted",
      "Discovery was interrupted",
      "warn",
    ],
    [
      "invalid-response",
      undefined,
      "▲ invalid answer",
      "Invalid model list",
      "warn",
    ],
    ["error", undefined, "▲ failed", "Discovery failed", "warn"],
  ];

  it.each(kinds)(
    "labels %s and explains it",
    (kind, status, label, headline, role) => {
      const item = failure(kind, status);
      const short = failureLabel(item);
      expect(short.text).toBe(label);
      expect(short.text.startsWith("▲ ")).toBe(true);
      const sentences = failureSentences(item, "https://orion.test", undefined);
      expect(sentences.headline).toBe(headline);
      expect(sentences.role).toBe(role);
      expect(sentences.advice.length).toBeGreaterThan(0);
    },
  );

  it("colors only rejected and denied keys as errors in the header", () => {
    const errors = kinds
      .filter(
        ([kind, status]) =>
          failureLabel(failure(kind, status)).role === "error",
      )
      .map(([kind]) => kind);
    expect(errors).toEqual(["unauthorized", "forbidden"]);
  });

  it("counts a rate limit down when the wait is known and says it limits the list, not inference", () => {
    const sentences = failureSentences(
      failure("rate-limited", 429),
      undefined,
      42,
    );
    expect(sentences.headline).toBe("Catalog rate limited · retry in 42 s");
    expect(sentences.advice).toContain("not inference");
  });

  it("names the endpoint generically when the origin is unknown", () => {
    expect(
      failureSentences(failure("unreachable"), undefined, undefined).headline,
    ).toBe("Can't reach the endpoint");
    expect(
      failureSentences(failure("timeout"), undefined, undefined).headline,
    ).toBe("the endpoint did not answer in time");
  });

  it("uses timeout wording only for the timeout kind", () => {
    for (const [kind, status] of kinds) {
      if (kind === "timeout") continue;
      const sentences = failureSentences(
        failure(kind, status),
        "https://orion.test",
        undefined,
      );
      expect(`${sentences.headline} ${sentences.advice}`).not.toMatch(
        /time(d)? ?out|in time/i,
      );
    }
  });

  it("falls back to a class word when an HTTP kind carries no status", () => {
    expect(
      failureSentences(failure("server-error"), undefined, undefined).headline,
    ).toBe("Server error (5xx)");
    expect(
      failureSentences(failure("http-error"), undefined, undefined).headline,
    ).toBe("Unexpected answer (HTTP)");
  });

  it("says no request was sent when a blocking address issue explains unreachable", () => {
    expect(
      failureSentences(
        failure("unreachable"),
        undefined,
        undefined,
        BLOCKING_ISSUE,
      ),
    ).toEqual({
      headline: "No request sent: GW_HOST is not set",
      advice: "Set GW_HOST.",
      role: "warn",
    });
  });

  it("adds a possible address issue to the usual unreachable advice", () => {
    const usual = failureSentences(
      failure("unreachable"),
      "https://orion.test",
      undefined,
    );
    expect(
      failureSentences(
        failure("unreachable"),
        "https://orion.test",
        undefined,
        POSSIBLE_ISSUE,
      ),
    ).toEqual({ ...usual, advice: `${usual.advice} Check TENANT too.` });
  });

  it("ignores an address issue for every other failure kind", () => {
    for (const [kind, status] of kinds) {
      if (kind === "unreachable") continue;
      const item = failure(kind, status);
      expect(
        failureSentences(item, undefined, undefined, BLOCKING_ISSUE),
        kind,
      ).toEqual(failureSentences(item, undefined, undefined));
    }
  });
});

describe("a provider whose address has no origin", () => {
  const incomplete = group({
    endpoint: undefined,
    addressIssue: BLOCKING_ISSUE,
  });
  const failed = record({ failure: failure("unreachable"), lastGoodAt: null });
  const context = { width: 72, now: NOW, serverAvailable: true };

  it("names the missing variable in provider details and explains the failure with it", () => {
    const lines = text(providerDetailLines(incomplete, failed, context));
    expect(lines).toContain("orion · GW_HOST is not set");
    expect(lines.join(" ")).toContain("No request sent: GW_HOST is not set");
    expect(lines).toContain("Set GW_HOST.");
  });

  it("names the missing variable next to the provider in model details", () => {
    expect(
      flat(
        modelDetailLines(incomplete, model(), { width: 49, current: false }),
      ),
    ).toContain("Orion · GW_HOST is not set");
  });

  it("names the missing variable as the endpoint in the evidence", () => {
    const row = "Endpoint       GW_HOST is not set";
    expect(text(modelEvidenceLines(incomplete, model(), 72))).toContain(row);
    expect(text(providerEvidenceLines(incomplete, failed, 72))).toContain(row);
  });

  it("blames ACTUALYZE_OPENAI_BASE_URL, not settings.baseURL, for the built-in provider's unusable address", () => {
    const [builtIn] = collectModelGroups({
      providers: [
        {
          id: "actualyze",
          name: "Actualyze",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: UNUSABLE_BASE_URL, probe: "actualyze" },
        },
      ],
      models: [],
    });
    const details = flat(
      providerDetailLines(builtIn, { ...failed, id: "actualyze" }, context),
    );
    const summary = "ACTUALYZE_OPENAI_BASE_URL is not a usable address";
    expect(details).toContain(`actualyze · ${summary}`);
    expect(details).toContain(`No request sent: ${summary}`);
    expect(details).toMatch(
      /environment of OpenCode's server, set ACTUALYZE_OPENAI_BASE_URL to a full address/,
    );
    expect(details).toMatch(/unset it to use app\.actualyze\.ai/);
    expect(details).not.toMatch(/settings\.baseURL|\$\{|VPN/);
  });
});

describe("providerStatus", () => {
  it("shows nothing for a provider scout has no record of", () => {
    expect(providerStatus(undefined)).toBeUndefined();
  });

  it("shows checking while discovering, even over a current failure", () => {
    expect(
      providerStatus(
        record({ discovering: true, failure: failure("unauthorized", 401) }),
      ),
    ).toEqual({ text: "○ checking", role: "info" });
  });

  it("shows waiting before the first result", () => {
    expect(
      providerStatus(
        record({ lastGoodAt: null, resultEpoch: null, credentialEpoch: 0 }),
      ),
    ).toEqual({ text: "○ waiting", role: "info" });
    expect(providerStatus(record({ lastGoodAt: null }))).toEqual({
      text: "○ waiting",
      role: "info",
    });
  });

  it("shows a current failure over the last good inventory", () => {
    expect(
      providerStatus(record({ failure: failure("rate-limited", 429) }))?.text,
    ).toBe("▲ rate limited");
  });

  it("shows that a held provider needs a restart, with or without a result", () => {
    for (const held of [
      record({ held: true }),
      record({ held: true, lastGoodAt: null, resultEpoch: null }),
      record({ held: true, failure: failure("timeout") }),
    ])
      expect(providerStatus(held)).toEqual({
        text: "▲ restart needed",
        role: "warn",
      });
  });
});

describe("needsAttention", () => {
  it("is true for a held provider, current or not", () => {
    expect(needsAttention(record({ held: true }))).toBe(true);
    expect(
      needsAttention(
        record({ held: true, credentialEpoch: 2, resultEpoch: null }),
      ),
    ).toBe(true);
  });

  it("is true only for a failure that belongs to the current credential", () => {
    expect(needsAttention(undefined)).toBe(false);
    expect(needsAttention(record())).toBe(false);
    expect(needsAttention(record({ failure: failure("timeout") }))).toBe(true);
    expect(
      needsAttention(
        record({
          failure: failure("timeout"),
          credentialEpoch: 2,
          resultEpoch: 1,
        }),
      ),
    ).toBe(false);
  });
});

describe("an unknown configured probe", () => {
  const configured = (
    probe: string,
    overrides: Partial<CatalogProviderRecord> = {},
  ): CatalogProviderRecord =>
    record({
      configuredProbe: knownScalar(probe, "pre-existing", "configured"),
      ...overrides,
    });
  const WARNING = `▲ Unknown probe "no-such-probe"; use auto or one of: ${PROBE_KEYS.join(", ")}`;
  const EFFECT =
    "No probe runs, so the models get no limits, prices, or capabilities from the server.";
  /** Provider details, with the group's probe taken from the record as the browser does. */
  const details = (rec: CatalogProviderRecord): Line[] =>
    providerDetailLines(
      group({
        configuredProbe:
          rec.configuredProbe.state === "known"
            ? rec.configuredProbe.value
            : undefined,
      }),
      rec,
      { width: 72, now: NOW, serverAvailable: true },
    );

  it("labels the provider header in the warning color instead of ready", () => {
    expect(providerStatus(configured("no-such-probe"))).toEqual({
      text: "▲ unknown probe",
      role: "warn",
    });
  });

  it.each([
    ["discovery runs", { discovering: true }, "○ checking"],
    [
      "the credential is unresolved",
      { credentialSource: "unresolved" as const },
      "○ resolving",
    ],
    [
      "the result is from an earlier credential",
      { credentialEpoch: 2 },
      "○ waiting",
    ],
    [
      "the latest discovery failed",
      { failure: failure("unauthorized", 401) },
      "▲ key rejected",
    ],
  ])("keeps the header's own label while %s", (_label, overrides, label) => {
    expect(providerStatus(configured("no-such-probe", overrides))?.text).toBe(
      label,
    );
  });

  it.each<[string, ScalarEvidence<string>]>([
    ["auto", knownScalar("auto", "pre-existing", "configured")],
    ["a known probe", knownScalar("omlx", "pre-existing", "configured")],
    ["no configured probe", unknownScalar()],
  ])("shows ready and no warning for %s", (_label, configuredProbe) => {
    const rec = record({ configuredProbe });
    expect(providerStatus(rec)).toEqual({ text: "● ready", role: "ok" });
    expect(needsAttention(rec)).toBe(false);
    expect(flat(details(rec))).not.toContain("Unknown probe");
  });

  it("flags exactly the configured values the probe registry does not run", () => {
    // Case variants, padding, and inherited object keys name no probe on the server.
    for (const value of [
      ...PROBE_KEYS,
      "auto",
      "no-such-probe",
      "AUTO",
      "OMLX",
      " vllm",
      "constructor",
      "__proto__",
    ]) {
      const runs = value === "auto" || toProbeKey(value) !== undefined;
      expect(providerStatus(configured(value))?.text, value).toBe(
        runs ? "● ready" : "▲ unknown probe",
      );
    }
  });

  it("explains it under the status line, listing every accepted value, and names no server type", () => {
    const lines = details(configured("no-such-probe"));
    const shown = text(lines);
    const status = shown.indexOf("● Ready · checked 10 min ago");
    const warning = shown.findIndex((row) => row.startsWith("▲ Unknown probe"));
    const serverType = shown.indexOf(
      "Server type    OpenAI-compatible, no probe",
    );
    expect(status).toBeGreaterThanOrEqual(0);
    expect(warning).toBeGreaterThan(status);
    expect(serverType).toBeGreaterThan(warning);
    expect(flat(lines)).toContain(`${WARNING} ${EFFECT}`);
    expect(roleOf(lines, "▲ Unknown probe")).toBe("warn");
  });

  it("still explains it in details while a failure takes the header", () => {
    const lines = flat(
      details(
        configured("no-such-probe", { failure: failure("unauthorized", 401) }),
      ),
    );
    expect(lines).toContain("▲ Key rejected (401)");
    expect(lines).toContain(WARNING);
  });

  it("quotes the value with JSON escaping, so quotes and control characters stay inside it", () => {
    const lines = details(configured('no"such\nprobe\u0007'));
    expect(flat(lines)).toContain(
      'Unknown probe "no\\"such\\nprobe\\u0007"; use auto or one of:',
    );
    const controls = [...text(lines).join("")].filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f;
    });
    expect(controls).toEqual([]);
  });
});

describe("relativeAge", () => {
  it.each([
    [undefined, undefined],
    [null, undefined],
    ["not a date", undefined],
    ["2026-10-11T08:09:30.000Z", "just now"],
    // A server clock ahead of the client still reads as just now.
    ["2026-10-11T08:20:00.000Z", "just now"],
    ["2026-10-11T08:06:00.000Z", "4 min ago"],
    ["2026-10-11T06:10:00.000Z", "2 h ago"],
    ["2026-10-09T08:10:00.000Z", "on 2026-10-09"],
  ])("reads %s as %s", (iso, expected) => {
    expect(relativeAge(iso, NOW)).toBe(expected);
  });
});

describe("capabilityCell", () => {
  it.each([
    ["confirmed", "T", "base"],
    ["assumed", "t", "muted"],
    ["inferred", "t", "muted"],
    ["unsupported", "·", "faint"],
    ["not-reported", "·", "faint"],
  ] as const)("renders %s as %s", (certainty, letter, role) => {
    expect(capabilityCell(certainty, "t")).toEqual({ text: letter, role });
  });
});

describe("modelDetailLines", () => {
  const detail = (
    row: ModelRow,
    extra: { current?: boolean; pickerBlocked?: string } = {},
  ) =>
    modelDetailLines(group(), row, {
      width: 49,
      current: extra.current ?? false,
      ...(extra.pickerBlocked ? { pickerBlocked: extra.pickerBlocked } : {}),
    });

  it("marks the current model, and otherwise says why the picker is blocked", () => {
    expect(
      text(detail(model(), { current: true, pickerBlocked: "blocked" })),
    ).toContain("● Current model");
    const blocked = text(
      detail(model(), { pickerBlocked: "Not in OpenCode's model list yet" }),
    );
    expect(blocked).toContain("Not in OpenCode's model list yet");
    expect(blocked).not.toContain("● Current model");
  });

  it("explains OpenCode's assumed context default and an unknown output limit", () => {
    const lines = detail(
      model({
        context: 200_000,
        output: undefined,
        provenance: {
          context: knownScalar(200_000, "host-default", "assumed"),
        },
      }),
    );
    expect(flat(lines)).toContain(
      "Context Not reported; OpenCode uses 200,000",
    );
    expect(flat(lines)).toContain(
      "Max output Not reported; OpenCode asks for up to 32,000, fewer if the prompt leaves less room",
    );
    expect(roleOf(lines, "Not reported; OpenCode")).toBe("faint");
  });

  it("labels inferred limits and an assumed output limit", () => {
    const lines = text(
      detail(
        model({
          provenance: {
            context: knownScalar(128_000, "models.dev", "inferred"),
            output: knownScalar(16_000, "host-default", "assumed"),
          },
        }),
      ),
    );
    expect(lines).toContain("Context        128K tokens (inferred)");
    expect(lines).toContain("Max output     16K tokens (assumed)");
  });

  it("says Not reported for a context no source states", () => {
    expect(text(detail(model({ context: undefined })))).toContain(
      "Context        Not reported",
    );
  });

  it("groups capabilities by certainty", () => {
    const lines = text(
      detail(
        model({
          capabilities: {
            toolCall: CONFIRMED,
            reasoning: INFERRED,
            temperature: ASSUMED,
          },
          inputModalities: inputs({ image: UNSUPPORTED, pdf: CONFIRMED }),
        }),
      ),
    );
    expect(lines).toContain("Supports       tools, PDFs");
    expect(lines).toContain("Assumed        temperature (OpenCode default)");
    expect(lines.join("\n")).toMatch(
      /Inferred +reasoning \(from a\s+models\.dev match\)/,
    );
    expect(lines).toContain("Not supported  images");
    expect(lines).toContain("Not reported   audio, video");
  });

  it("treats a host denial of temperature as unsupported", () => {
    const lines = text(detail(model({ hostTemperature: false })));
    expect(lines).toContain("Not supported  temperature");
  });

  it("shows an embedding model's type instead of output and capabilities", () => {
    const lines = text(
      detail(
        model({
          type: "embedding",
          capabilities: {
            toolCall: CONFIRMED,
            reasoning: unknownCapability(),
            temperature: unknownCapability(),
          },
        }),
      ),
    );
    expect(lines.join(" ").replace(/ +/g, " ")).toContain(
      "Type Embedding model; not available for chat",
    );
    expect(lines.some((line) => line.startsWith("Max output"))).toBe(false);
    expect(lines.some((line) => line.startsWith("Supports"))).toBe(false);
  });

  it("prints prices with fixed decimals, cache prices, and every context tier", () => {
    const lines = text(
      detail(
        model({
          cost: {
            input: knownScalar(3, "unmatched-host", "unmatched"),
            output: knownScalar(15, "unmatched-host", "unmatched"),
            cacheRead: knownScalar(0.3, "unmatched-host", "unmatched"),
            cacheWrite: unknownScalar(),
          },
          priceTiers: [{ above: 200_000, input: 6, output: 22.5 }],
        }),
      ),
    );
    expect(lines).toContain("Price per 1M   $3.00 in · $15.00 out");
    expect(lines).toContain("Cache per 1M   $0.30 read · write not reported");
    expect(lines).toContain("Above 200K     $6.00 in · $22.50 out");
  });

  it("keeps a tier's cache prices on its own threshold line", () => {
    const lines = text(
      detail(
        model({
          priceTiers: [
            {
              above: 200_000,
              input: 6,
              output: 22.5,
              cacheRead: 0.6,
              cacheWrite: 7.5,
            },
            { above: 1_000_000, cacheRead: 1.2 },
          ],
        }),
      ),
    );
    expect(lines).toContain("Above 200K     $6.00 in · $22.50 out · cache");
    expect(lines).toContain("               $0.60 read · $7.50 write");
    expect(lines).toContain("Above 1M       cache $1.20 read · write");
    expect(lines).toContain("               not reported");
  });

  it("says Not reported for an unpriced model", () => {
    const lines = detail(model());
    expect(text(lines)).toContain("Price per 1M   Not reported");
    expect(roleOf(lines, "Not reported")).toBe("faint");
  });

  it("keeps http:// visible and puts a long endpoint on its own line", () => {
    const lines = text(
      modelDetailLines(
        group({ provider: "Mock compat", endpoint: "http://127.0.0.1:47932" }),
        model(),
        { width: 49, current: false },
      ),
    );
    expect(lines).toContain("Provider       Mock compat");
    expect(lines).toContain("               http://127.0.0.1:47932");
    expect(lines.some((line) => line.trimEnd().endsWith("·"))).toBe(false);
  });

  it("shows the provider with its origin but no scheme, and notes a model hidden from the picker", () => {
    const lines = text(
      detail(
        model({ enabled: false, family: "llama", quantization: "Q4_K_M" }),
      ),
    );
    expect(lines).toContain("Provider       Orion · orion.test");
    expect(lines).toContain("Family         llama · Q4_K_M");
    expect(lines).toContain("Picker         Hidden from OpenCode's");
    expect(lines).toContain("               model picker");
  });
});

describe("modelSummaryLine", () => {
  const summary = (row: ModelRow, width = 200): string =>
    modelSummaryLine(row, width)
      .map((segment) => segment.text)
      .join("");
  const priced = (): ModelRow =>
    model({
      cost: {
        input: knownScalar(0.15, "unmatched-host", "unmatched"),
        output: knownScalar(0.6, "unmatched-host", "unmatched"),
        cacheRead: unknownScalar(),
        cacheWrite: unknownScalar(),
      },
      capabilities: {
        toolCall: CONFIRMED,
        reasoning: CONFIRMED,
        temperature: unknownCapability(),
      },
    });

  it("leaves out whole items that do not fit and counts them in +N", () => {
    const full = summary(priced());
    expect(full).toBe(
      "Model One · $0.15/$0.60 per 1M · 16K out · tools, reasoning",
    );
    // One column short of the last capability: it goes, counted as +1.
    expect(summary(priced(), full.length - 1)).toBe(
      "Model One · $0.15/$0.60 per 1M · 16K out · tools +1",
    );
    expect(summary(priced(), 40)).toBe("Model One · $0.15/$0.60 per 1M +3");
    // A name that alone is too wide is cut; nothing else follows.
    expect(summary(priced(), 6)).toBe("Model…");
  });

  // A trailing U+0600 would attach to the space of " · " after it and a
  // leading U+093E to the space before the line. The preview drops both.
  it.each([
    ["ends with a prepended mark", "Model One\u0600"],
    ["starts with a spacing mark", "\u093eModel One"],
  ])(
    "draws a fitting name that %s without the joining character",
    (_, name) => {
      const expected =
        "Model One · $0.15/$0.60 per 1M · 16K out · tools, reasoning";
      const line = summary({ ...priced(), name }, expected.length);
      expect(line).toBe(expected);
      expect(textWidth(line)).toBe(expected.length);
    },
  );

  it("shows the context and says the price is not reported for an unpriced model", () => {
    expect(summary(model({ context: 131_072 }))).toMatch(
      /^Model One · 131K · price not reported · /,
    );
  });

  it("puts name, price, output, then confirmed capabilities", () => {
    expect(
      summary(
        model({
          cost: {
            input: knownScalar(3, "unmatched-host", "unmatched"),
            output: unknownScalar(),
            cacheRead: unknownScalar(),
            cacheWrite: unknownScalar(),
          },
          capabilities: {
            toolCall: CONFIRMED,
            reasoning: ASSUMED,
            temperature: unknownCapability(),
          },
        }),
      ),
    ).toBe("Model One · $3/? per 1M · 16K out · tools");
  });

  it("calls an embedding model one and skips output and capabilities", () => {
    expect(summary(model({ type: "embedding" }))).toMatch(
      / · price not reported · embedding model$/,
    );
  });

  it("leaves out an output limit no source reports", () => {
    expect(summary(model({ output: undefined }))).not.toMatch(/ out/);
  });
});

describe("providerDetailLines", () => {
  const detail = (
    rec: CatalogProviderRecord | undefined,
    extra: {
      serverAvailable?: boolean;
      retryInSeconds?: number;
      group?: ProviderGroup;
    } = {},
  ): string[] =>
    text(
      providerDetailLines(extra.group ?? group(), rec, {
        width: 72,
        now: NOW,
        serverAvailable: extra.serverAvailable ?? true,
        ...(extra.retryInSeconds === undefined
          ? {}
          : { retryInSeconds: extra.retryInSeconds }),
      }),
    );

  it("says discovery details are unavailable without scout's server half, and offers no refresh", () => {
    const lines = detail(record(), { serverAvailable: false });
    expect(lines).toContain(
      "Discovery details unavailable; showing OpenCode's model list.",
    );
    expect(lines.some((line) => line.startsWith("Refresh"))).toBe(false);
  });

  it("says when scout has no record of the provider", () => {
    const lines = detail(undefined);
    expect(lines).toContain(
      "Not discovered by scout; showing OpenCode's model list.",
    );
    expect(lines.some((line) => line.startsWith("Key"))).toBe(false);
  });

  it("shows checking while discovery runs", () => {
    expect(detail(record({ discovering: true }))).toContain(
      "○ Checking the model list…",
    );
  });

  it("says a held provider waits for OpenCode and needs a restart, next to its stored models", () => {
    const lines = detail(record({ held: true }));
    expect(lines).toContain("▲ Waiting for OpenCode to finish loading");
    expect(lines.join(" ")).toContain("Restart OpenCode to refresh models.");
    expect(lines).toContain(
      "Showing 1 model from the last good check, 10 min ago.",
    );
    const empty = detail(
      record({ held: true, lastGoodAt: null, resultEpoch: null }),
    );
    expect(empty.join("\n")).not.toContain("last good check");
  });

  it.each([
    ["an unresolved credential", { credentialSource: "unresolved" as const }],
    [
      "a result from an earlier credential",
      { credentialEpoch: 2, failure: failure("unauthorized", 401) },
    ],
  ])("waits for the current credential with %s", (_label, overrides) => {
    const lines = detail(record(overrides));
    expect(lines).toContain("○ Waiting for the current credential");
    expect(lines.join("\n")).not.toContain("Key rejected");
  });

  it("explains a current failure, its age, and the last good models", () => {
    const lines = detail(
      record({
        failure: failure("unauthorized", 401),
        lastAttemptAt: "2026-10-11T08:05:00.000Z",
      }),
    );
    expect(lines).toContain("▲ Key rejected (401) · checked 5 min ago");
    expect(lines.join(" ")).toContain(
      "Fix settings.apiKey or connect another key, then press r.",
    );
    expect(lines).toContain(
      "Showing 1 model from the last good check, 10 min ago.",
    );
  });

  it("does not claim a last good check before any success", () => {
    const lines = detail(
      record({ failure: failure("unreachable"), lastGoodAt: null }),
    );
    expect(lines).toContain(
      "▲ Can't reach https://orion.test · checked 10 min ago",
    );
    expect(lines.join("\n")).not.toContain("last good check");
  });

  it("passes the throttle wait into the rate-limit headline and the refresh line", () => {
    const lines = detail(record({ failure: failure("rate-limited", 429) }), {
      retryInSeconds: 30,
    });
    expect(lines[2]).toMatch(/^▲ Catalog rate limited · retry in 30 s/);
    expect(lines).toContain("Refresh        available in 30 s");
  });

  it("shows ready with its age and r now", () => {
    const lines = detail(record());
    expect(lines).toContain("● Ready · checked 10 min ago");
    expect(lines).toContain("Refresh        r now");
  });

  it.each([
    ["connection", "connected key"],
    ["settings", "settings.apiKey"],
    ["headers", "provider headers"],
    ["none", "no key"],
    ["unresolved", "not resolved yet"],
  ] as const)("names the %s credential source", (source, words) => {
    expect(detail(record({ credentialSource: source }))).toContain(
      `Key            ${words}`,
    );
  });

  it("counts chat, embedding, and declared models and names the server type", () => {
    const lines = detail(record(), {
      group: group({
        resolvedProbe: "vllm",
        models: [
          model({ origin: "pre-existing" }),
          model({ id: "m-2" }),
          model({ id: "e", type: "embedding" }),
        ],
      }),
    });
    expect(lines).toContain("Server type    vLLM, detected automatically");
    expect(lines).toContain("Models         2 chat · 1 embedding");
    expect(lines).toContain("Unchanged      1 declared in your config");
  });

  type Probes = Pick<ProviderGroup, "configuredProbe" | "resolvedProbe">;

  /**
   * The Server type value. The record carries the same configured probe as
   * the group, as both come from one catalog record.
   */
  const serverType = (probes: Probes): string | undefined =>
    detail(
      record({
        configuredProbe:
          probes.configuredProbe === undefined
            ? unknownScalar()
            : knownScalar(probes.configuredProbe, "pre-existing", "configured"),
      }),
      { group: group(probes) },
    )
      .find((line) => line.startsWith("Server type"))
      ?.replace(/^Server type +/, "");

  it.each<[Probes, string]>([
    [{ configuredProbe: "vllm", resolvedProbe: "vllm" }, "vLLM"],
    [
      { configuredProbe: "auto", resolvedProbe: "vllm" },
      "vLLM, detected automatically",
    ],
    [{ resolvedProbe: "vllm" }, "vLLM, detected automatically"],
    [{ configuredProbe: "omlx" }, "oMLX (not resolved yet)"],
    [{ configuredProbe: "auto" }, "OpenAI-compatible, no probe"],
    [{}, "OpenAI-compatible, no probe"],
    [{ configuredProbe: "no-such-probe" }, "OpenAI-compatible, no probe"],
  ])("describes the server type for %j", (probes, words) => {
    expect(serverType(probes)).toBe(words);
  });

  it.each([
    ["vllm", "vLLM"],
    ["tgi", "TGI"],
    ["koboldcpp", "KoboldCpp"],
  ])("names the %s probe %s", (key, name) => {
    expect(serverType({ configuredProbe: key, resolvedProbe: key })).toBe(name);
  });

  it.each([...PROBE_KEYS])(
    "shows the %s probe by one display name in every server type, never by its ID",
    (key) => {
      const name = serverType({ configuredProbe: key, resolvedProbe: key });
      expect(name).toBeTruthy();
      expect(name).not.toContain(key);
      expect(serverType({ resolvedProbe: key })).toBe(
        `${name}, detected automatically`,
      );
      expect(serverType({ configuredProbe: key })).toBe(
        `${name} (not resolved yet)`,
      );
    },
  );

  it("says none for a provider with no models and lists each warning once", () => {
    const lines = detail(record(), {
      group: group({
        models: [],
        warnings: [
          "not in the server's discovery catalog",
          "not in the server's discovery catalog",
        ],
      }),
    });
    expect(lines).toContain("Models         none");
    expect(
      lines.filter((line) => line.includes("discovery catalog")),
    ).toHaveLength(1);
  });
});

describe("modelEvidenceLines", () => {
  it("lists each field with its value and source, and dashes for unknowns", () => {
    const lines = text(
      modelEvidenceLines(
        group({ configuredProbe: "vllm", resolvedProbe: "vllm" }),
        model({
          origin: "discovered",
          quantization: "Q4_K_M",
          context: 200_000,
          capabilities: {
            toolCall: ASSUMED,
            reasoning: unknownCapability(),
            temperature: unknownCapability(),
          },
          provenance: {
            context: knownScalar(200_000, "host-default", "assumed"),
            quantization: knownScalar("Q4_K_M", "provider-probe", "reported"),
          },
        }),
        72,
      ),
    );
    expect(lines.join("\n")).toMatch(/Context +200,000 +OpenCode default/);
    expect(lines.join("\n")).toMatch(/Quantization +Q4_K_M +probe/);
    expect(lines.join("\n")).toMatch(/Tools +supported +OpenCode default/);
    expect(lines.join("\n")).toMatch(/Reasoning +not reported +—/);
    expect(lines.join("\n")).toMatch(/Input price +not reported +—/);
    expect(lines).toContain("Origin         discovered by scout");
    expect(lines).toContain("Probe          vllm → vllm");
    expect(lines).toContain("Endpoint       https://orion.test");
    expect(lines).toContain("Conflicts      none");
  });

  it.each([
    ["pre-existing", "declared in your config; scout leaves it unchanged"],
    [undefined, "OpenCode only; no discovery record"],
  ] as const)("describes origin %s", (origin, words) => {
    expect(
      text(
        modelEvidenceLines(group(), model(origin ? { origin } : {}), 72),
      ).join("\n"),
    ).toMatch(
      new RegExp(`Origin +${words.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")}`),
    );
  });

  it("lists every conflict and omits the probe line without probes", () => {
    const lines = text(
      modelEvidenceLines(
        group(),
        model({ warnings: ["first conflict", "second conflict"] }),
        72,
      ),
    );
    expect(lines).toContain("Conflicts      first conflict");
    expect(lines).toContain("               second conflict");
    expect(lines.some((line) => /^Probe {9}/.test(line))).toBe(false);
  });
});

describe("providerEvidenceLines", () => {
  it("says the rows come from OpenCode without a record", () => {
    expect(text(providerEvidenceLines(group(), undefined, 72))).toContain(
      "No discovery record; these rows come from OpenCode's model list.",
    );
  });

  it("lists attempts, timings, the failure with status and retry time, and epochs", () => {
    const lines = text(
      providerEvidenceLines(
        group(),
        record({
          failure: {
            kind: "rate-limited",
            at: AT,
            httpStatus: 429,
            retryAt: "2026-10-11T08:01:30.000Z",
          },
          nextRefreshAt: "2026-10-11T08:01:30.000Z",
          skippedModelIds: ["a", "b"],
          resultEpoch: null,
        }),
        72,
      ),
    );
    expect(lines).toContain(`Failure        rate-limited (429) at ${AT}`);
    expect(lines).toContain("Retry after    2026-10-11T08:01:30.000Z");
    expect(lines).toContain("Next refresh   2026-10-11T08:01:30.000Z");
    expect(lines).toContain("Skipped        2 model IDs");
    expect(lines).toContain("Epochs         credential 1 · result none");
  });

  it("says any time and none when nothing is throttled or failed", () => {
    const lines = text(providerEvidenceLines(group(), record(), 72));
    expect(lines).toContain("Next refresh   any time");
    expect(lines).toContain("Failure        none");
    expect(lines.some((line) => line.startsWith("Retry after"))).toBe(false);
  });
});

describe("wrapText and helpLines", () => {
  it("breaks at spaces and cuts a word longer than the line across lines", () => {
    expect(wrapText("one two three", 7)).toEqual(["one two", "three"]);
    expect(wrapText("supercalifragilistic", 5)).toEqual([
      "super",
      "calif",
      "ragil",
      "istic",
    ]);
    expect(wrapText("", 10)).toEqual([""]);
  });

  it("pulls the previous word down so the last line never holds one word alone", () => {
    expect(wrapText("one two three four", 13)).toEqual([
      "one two",
      "three four",
    ]);
    // The previous line keeps at least one word.
    expect(wrapText("alpha beta", 6)).toEqual(["alpha", "beta"]);
    // A long last word, such as a URL, may stand alone.
    expect(wrapText("a b c verylongword", 13)).toEqual([
      "a b c",
      "verylongword",
    ]);
    expect(wrapText("Copy sent: https://example.test/x", 22)).toEqual([
      "Copy sent:",
      "https://example.test/x",
    ]);
  });

  it("keeps words joined by a non-breaking space together and shows a space", () => {
    expect(wrapText(`Create a key (Read${NBSP}&${NBSP}Write) now`, 20)).toEqual(
      ["Create a key", "(Read & Write) now"],
    );
  });

  it("turns control characters into spaces instead of line breaks", () => {
    expect(wrapText("a\nb", 10)).toEqual(["a b"]);
  });

  it("gives each entry's wrapped line count under a pinned title", () => {
    const layout = helpLayout(
      "Keys",
      [
        { keys: "x", action: "clear search and filters now" },
        { keys: "y", action: "copy" },
      ],
      41,
    );
    expect(layout.pinned).toBe(2);
    expect(layout.entries).toEqual([2, 1]);
    expect(layout.lines).toHaveLength(2 + 3);
  });

  it("wraps a long action under itself, past the key column", () => {
    const lines = text(
      helpLines(
        "Keys",
        [{ keys: "x", action: "clear search and filters now" }],
        41,
      ),
    );
    expect(lines[0]).toBe("Keys");
    expect(lines[2]).toBe(`${"x".padEnd(25)}clear search and`);
    expect(lines[3]).toBe(`${" ".repeat(25)}filters now`);
  });
});
