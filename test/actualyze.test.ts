import { describe, expect, it, vi } from "vitest";
import {
  actualyzeBaseURL,
  registerActualyzeIntegration,
  type IntegrationEditor,
} from "../src/actualyze";
import { expandBaseURL } from "../src/base-url";
import { UNUSABLE_BASE_URL } from "../src/constants";

describe("actualyzeBaseURL", () => {
  const PRODUCTION = "https://app.actualyze.ai/openai/v1";

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["blank", " \t\n"],
  ])(
    "is the production endpoint while ACTUALYZE_OPENAI_BASE_URL is %s",
    (_label, value) => {
      expect(actualyzeBaseURL({ ACTUALYZE_OPENAI_BASE_URL: value })).toBe(
        PRODUCTION,
      );
    },
  );

  it.each([
    [
      " https://Staging.Example:443/openai/v1/#x",
      "https://staging.example/openai/v1",
    ],
    ["http://127.0.0.1:3001/openai/v1", "http://127.0.0.1:3001/openai/v1"],
    ["https://user:secret@staging.example/v1", "https://staging.example/v1"],
    [
      "https://staging.example/v1?env=$dev",
      "https://staging.example/v1?env=$dev",
    ],
    ["https://app.actualyze.ai/openai/v1/", PRODUCTION],
  ])("takes the http(s) address %j, normalized", (value, expected) => {
    expect(actualyzeBaseURL({ ACTUALYZE_OPENAI_BASE_URL: value })).toBe(
      expected,
    );
  });

  it.each([
    ["a host without a scheme", "staging.example/openai/v1"],
    ["a host and port without a scheme", "localhost:3001/v1"],
    ["a login without a scheme", "user:secret@staging.example/v1"],
    ["another scheme", "ftp://staging.example/v1"],
    ["a scheme without a host", "https://"],
    ["a port that is not a number", "https://staging.example:port/v1"],
    ["text", "not a url"],
    ["the word a script leaves for a missing value", "undefined"],
    ["a placeholder for the host", "https://${GW_HOST}/openai/v1"],
    ["a placeholder in the host", "https://eu.${GW_ZONE}.example/openai/v1"],
    ["a placeholder for the port", "https://gw.example:${GW_PORT}/openai/v1"],
    ["a placeholder for the origin", "${GW_ORIGIN}/openai/v1"],
    ["a placeholder for the whole address", "${GW_URL}"],
    ["a placeholder in the path", "https://gw.example/${TENANT}/v1"],
    ["a placeholder in the query", "https://gw.example/v1?tenant=${TENANT}"],
    ["a placeholder in the login", "https://${GW_LOGIN}@gw.example/v1"],
    ["a percent-encoded placeholder in the host", "https://$%7BGW_HOST%7D/v1"],
    [
      "a placeholder that only URL parsing joins, across a tab",
      "https://$\t{GW_HOST}/v1",
    ],
  ])("is unusable, never production, for %s", (_label, value) => {
    const baseURL = actualyzeBaseURL({
      ACTUALYZE_OPENAI_BASE_URL: value,
      GW_HOST: "gw.example",
      GW_ORIGIN: "https://gw.example",
      GW_URL: "https://gw.example/openai/v1",
      TENANT: "acme",
    });
    expect(baseURL).toBe(UNUSABLE_BASE_URL);
  });

  it("gives an unusable address that is one placeholder and no URL", () => {
    expect(UNUSABLE_BASE_URL).toMatch(/^\$\{[^{}]+\}$/);
    expect(URL.canParse(UNUSABLE_BASE_URL)).toBe(false);
  });

  // On macOS, Node answers a lookup of `NAME=anything` with the value of
  // NAME, which a plain object does not, so this needs the real environment.
  it("gives an unusable address that the real environment never fills in", () => {
    const value = "https://staging.example/openai/v1";
    vi.stubEnv("ACTUALYZE_OPENAI_BASE_URL", value);
    try {
      expect(
        expandBaseURL("${ACTUALYZE_OPENAI_BASE_URL}", undefined, process.env),
      ).toBe(value);
      expect(expandBaseURL(UNUSABLE_BASE_URL, undefined, process.env)).toBe(
        UNUSABLE_BASE_URL,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

interface FakeIntegration {
  ref: { id: string; name: string };
  methods: Array<{ type: string; names?: readonly string[] }>;
}

/** Mirrors the host editor: `method.update` replaces a method of the same type. */
function fakeIntegrationEditor(initial: FakeIntegration[] = []) {
  const entries = new Map(initial.map((entry) => [entry.ref.id, entry]));
  const entry = (id: string): FakeIntegration => {
    const current = entries.get(id) ?? { ref: { id, name: id }, methods: [] };
    entries.set(id, current);
    return current;
  };
  const editor = {
    get: (id: string) => entries.get(id)?.ref,
    update: (id: string, update: (ref: FakeIntegration["ref"]) => void) =>
      update(entry(id).ref),
    method: {
      update: ({
        integrationID,
        method,
      }: {
        integrationID: string;
        method: FakeIntegration["methods"][number];
      }) => {
        const methods = entry(integrationID).methods;
        const index = methods.findIndex((m) => m.type === method.type);
        if (index === -1) methods.push(method);
        else methods[index] = method;
      },
    },
  } as unknown as IntegrationEditor;
  return { editor, entries };
}

describe("registerActualyzeIntegration", () => {
  it("offers a stored key and the ACTUALYZE_API_KEY variable under the provider's ID", () => {
    const { editor, entries } = fakeIntegrationEditor();
    registerActualyzeIntegration(editor);
    expect([...entries.keys()]).toEqual(["actualyze"]);
    expect(entries.get("actualyze")).toEqual({
      ref: { id: "actualyze", name: "Actualyze" },
      methods: [{ type: "key" }, { type: "env", names: ["ACTUALYZE_API_KEY"] }],
    });
  });

  it("adds nothing next to an actualyze integration registered by a catalog", () => {
    const catalog: FakeIntegration = {
      ref: { id: "actualyze", name: "Actualyze (catalog)" },
      methods: [{ type: "env", names: ["ACTUALYZE_TOKEN"] }],
    };
    const { editor, entries } = fakeIntegrationEditor([
      structuredClone(catalog),
    ]);
    registerActualyzeIntegration(editor);
    expect([...entries.values()]).toEqual([catalog]);
  });

  it("does not throw when the editor rejects an update", () => {
    const { editor } = fakeIntegrationEditor();
    (editor.method as { update: unknown }).update = () => {
      throw new Error("rejected");
    };
    expect(() => registerActualyzeIntegration(editor)).not.toThrow();
  });
});
