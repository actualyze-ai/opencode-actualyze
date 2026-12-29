import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { mergeHeaders } from "@opencode/core/aisdk-native";
import { normalize } from "@opencode/core/config/normalize";
import { decision, integrationResource } from "@opencode/core/managed-policy";
import { match as matchWildcard } from "@opencode/core/util/wildcard";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Two controls over the `node:fs` calls startup makes. `fence` makes every
// path outside the fixture root report missing, so the project walk never
// reads the real parents of the temporary directory. `denied` makes
// `statSync` fail with EACCES for one path, so a permission error can be
// simulated without changing file modes.
const fsControl = vi.hoisted(() => ({
  fence: [] as string[],
  denied: undefined as string | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const outside = (input: unknown): boolean =>
    fsControl.fence.length > 0 &&
    typeof input === "string" &&
    !fsControl.fence.some(
      (fence) => input === fence || input.startsWith(fence + path.sep),
    );
  const missing = (input: unknown) =>
    Object.assign(new Error(`no such file: ${String(input)}`), {
      code: "ENOENT",
    });
  const statSync = ((...args: Parameters<typeof actual.statSync>) => {
    if (fsControl.denied !== undefined && args[0] === fsControl.denied)
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    if (outside(args[0])) throw missing(args[0]);
    return actual.statSync(...args);
  }) as typeof actual.statSync;
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    if (outside(args[0])) throw missing(args[0]);
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  const realpathSync = Object.assign(
    (...args: Parameters<typeof actual.realpathSync>) => {
      if (outside(args[0])) throw missing(args[0]);
      return actual.realpathSync(...args);
    },
    { native: actual.realpathSync.native },
  ) as typeof actual.realpathSync;
  const fenced = { statSync, readFileSync, realpathSync };
  return { ...actual, ...fenced, default: { ...actual, ...fenced } };
});
import { ACTUALYZE_ENV, ACTUALYZE_PROBE_ID } from "../src/constants";
import {
  normalizeBaseURL,
  type DiscoveryResult,
  type DiscoveryTarget,
} from "../src/discover";
import {
  createStore,
  credentialKeys,
  targetKeys,
  type Binding,
} from "../src/store";
import {
  acceptedProviderEntry,
  atLeastFoldMinimum,
  environmentCredential,
  hostFoldMatches,
  parseJsonc,
  pathKind,
  readConfiguration,
  readConfiguredEntries,
  readsGroupPolicy,
  startupDiscovery,
  substitute,
  type ConfiguredEntry,
} from "../src/startup";
import { createTransformState, eligibleTarget } from "../src/transform";
import { readOptions } from "../src/refresher";

const BASE = "http://127.0.0.1:9/openai/v1";

function providerJSON(
  id: string,
  settings: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({ providers: { [id]: { settings, ...extra } } });
}

let root: string;
let cwd: string;
let configHome: string;
let system: string;
let plist: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "scout-startup-"));
  cwd = path.join(root, "project");
  configHome = path.join(root, "xdg-config");
  system = path.join(root, "system");
  plist = path.join(root, "managed", "ai.opencode.managed.plist");
  mkdirSync(path.join(cwd, ".opencode"), { recursive: true });
  mkdirSync(path.join(configHome, "opencode"), { recursive: true });
  // The temporary directory can sit behind a symbolic link (`/var` on
  // macOS), so both spellings of the fixture root are inside the fence.
  fsControl.fence = [root, realpathSync(root)];
});

afterEach(() => {
  fsControl.fence = [];
  fsControl.denied = undefined;
  rmSync(root, { recursive: true, force: true });
});

const HOST = { name: "cli", version: "2.4.6" };
const PROJECT_ID = "abc";

// The system directory and the managed preference plist point into the
// test's own directory, so the machine's managed configuration never leaks
// into a case.
const sources = (env: Record<string, string | undefined> = {}) => ({
  env: { XDG_CONFIG_HOME: configHome, ...env },
  cwd,
  home: root,
  systemDirectory: system,
  preferences: [plist],
  app: HOST,
  projectID: PROJECT_ID,
});

const overlayFile = (projectID = PROJECT_ID, name = "opencode.json") =>
  path.join(configHome, "opencode", "project", projectID, name);

const write = (file: string, text: string): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

const actualyzeAt = (baseURL: string, apiKey = "k"): string =>
  providerJSON("actualyze", { baseURL, apiKey, probe: ACTUALYZE_PROBE_ID });

describe("parseJsonc", () => {
  it("accepts terminated comments outside strings, escaped quotes and a trailing comma after the last member or element", () => {
    const text = `{
      // a comment
      "a": "http://x/y", /* block */ "b": "// not a comment", "c": "/* nor this */",
      "q": "q\\"//x",
      "list": [1, -2.5e1, true, null, // last
      ],
      "settings": { "apiKey": "a,b", "probe": "actualyze", /* end */ },
    }`;
    expect(parseJsonc(text)).toEqual({
      ok: true,
      value: {
        a: "http://x/y",
        b: "// not a comment",
        c: "/* nor this */",
        q: 'q"//x',
        list: [1, -25, true, null],
        settings: { apiKey: "a,b", probe: "actualyze" },
      },
    });
  });

  // A failure is definite when jsonc-parser reports an error for the text
  // too; startup then knows OpenCode rejects it.
  it.each([
    [
      "an unterminated block comment after a complete object",
      '{"a": 1} /*',
      true,
    ],
    ["a comma with no member before it", "{,}", true],
    ["a comma with no element before it", "[,]", true],
    ["two commas in a row", "[1,,]", true],
    ["text after the value", '{"a": 1} x', true],
    ["a raw control character in a string", '{"a": "x\ty"}', true],
    ["a leading zero", '{"a": 01}', true],
    ["a single-quoted string", "{'a': 1}", true],
    ["an empty document", "", false],
    ["a byte order mark", '\ufeff{"a": 1}', false],
    ["a line separator in a line comment", '{"a": 1} // x\u2028', false],
    ["a __proto__ key", '{"__proto__": {"a": 1}}', false],
    ["a number that overflows to infinity", '{"a": 1e999}', false],
  ])("rejects %s", (_name, text, definite) => {
    expect(parseJsonc(text)).toEqual({ ok: false, definite });
  });
});

describe("hostFoldMatches", () => {
  it.each([
    [{ name: "cli", version: "2.4.5" }, {}, true],
    [{ name: "cli-node", version: "2.4.6" }, {}, true],
    [
      { name: "desktop", version: "2.4.6" },
      { OPENCODE_CLIENT: "desktop" },
      true,
    ],
    [{ name: "", version: "2.4.6" }, { OPENCODE_CLIENT: "" }, true],
    [{ name: "cli", version: "2.4.6" }, { OPENCODE_CLIENT: "acp" }, false],
    [{ name: "desktop", version: "2.4.6" }, {}, false],
    [{ name: "my-app", version: "2.4.6" }, {}, false],
    [{ name: "sdk", version: "2.4.6" }, {}, false],
    [{ name: "sdk", version: "2.4.6" }, { OPENCODE_CLIENT: "sdk" }, false],
    [{ name: "cli", version: "2.4.7" }, {}, true],
    [{ name: "cli", version: "2.4.4" }, {}, false],
    [{ name: "cli", version: "unknown" }, {}, false],
    [{ name: "cli" }, {}, false],
    [undefined, {}, false],
  ])("given %j in %j answers %s", (app, env, expected) => {
    expect(hostFoldMatches(app, env)).toBe(expected);
  });
});

describe("atLeastFoldMinimum", () => {
  it.each([
    ["2.4.5", true],
    ["2.4.6", true],
    ["2.4.7", true],
    ["2.5.0", true],
    ["3.0.0", true],
    ["2.4.5+build.7", true],
    ["2.4.6-beta.1", true],
    ["2.4.7-beta.1", true],
    ["2.4.4", false],
    ["2.4.5-rc.1", false],
    ["2.3.9", false],
    ["1.9.9", false],
  ])(
    "orders %s against 2.4.5 by semantic version precedence: %s",
    (version, expected) => {
      expect(atLeastFoldMinimum(version)).toBe(expected);
    },
  );

  it.each([
    "unknown",
    "local",
    "",
    "2.4",
    "v2.4.6",
    "02.4.6",
    "2.4.6-",
    "2.4.6-01",
  ])("refuses %j, which is not a semantic version", (version) => {
    expect(atLeastFoldMinimum(version)).toBe(false);
  });
});

describe("readsGroupPolicy", () => {
  it.each([
    ["2.4.5", false],
    ["2.5.99", false],
    ["2.6.0-beta.1", true],
    ["2.6.0", true],
    ["2.6.1", true],
    ["2.10.0", true],
    ["3.0.0", true],
  ])("on Windows, answers for OpenCode %s: %s", (version, expected) => {
    expect(readsGroupPolicy("win32", { name: "cli", version })).toBe(expected);
  });

  it.each([
    ["no app", undefined],
    ["a null app", null],
    ["an app without a version", { name: "cli" }],
    ["a version that is not a string", { name: "cli", version: 2.5 }],
    ["a version that is not semantic", { name: "cli", version: "local" }],
  ])("on Windows, counts %s as a possible reader", (_name, app) => {
    expect(readsGroupPolicy("win32", app)).toBe(true);
  });

  it.each([
    ["darwin", "2.6.0"],
    ["linux", "2.6.0"],
    ["darwin", "local"],
    ["linux", "local"],
  ] as const)("on %s, answers false for OpenCode %s", (platform, version) => {
    expect(readsGroupPolicy(platform, { name: "cli", version })).toBe(false);
  });
});

/** Settings for the provider package, by the type they document. */
const PACKAGE_SETTINGS = {
  string: [
    "name",
    "organization",
    "previousResponseId",
    "project",
    "promptCacheKey",
    "promptCacheRetention",
    "provider",
    "reasoningContext",
    "reasoningEffort",
    "reasoningMode",
    "reasoningSummary",
    "safetyIdentifier",
    "serviceTier",
    "systemMessageMode",
    "textVerbosity",
    "truncation",
  ],
  boolean: [
    "forceReasoning",
    "includeUsage",
    "parallelToolCalls",
    "store",
    "strictJsonSchema",
    "structuredOutputs",
    "supportsStructuredOutputs",
  ],
  integer: ["maxCompletionTokens", "maxToolCalls", "topLogprobs"],
  object: [
    "allowedTools",
    "body",
    "experimental",
    "extraBody",
    "logitBias",
    "native",
    "providerOptions",
    "streamOptions",
  ],
  stringRecord: ["metadata", "queryParams"],
  stringList: ["include"],
  list: ["contextManagement"],
  booleanOrInteger: ["logprobs"],
} as const;
type SettingType = keyof typeof PACKAGE_SETTINGS;

/** One value of each type, and one that is nearly of that type. */
const SETTING_VALUES: Record<SettingType, { right: unknown; wrong: unknown }> =
  {
    string: { right: "x", wrong: 1 },
    boolean: { right: false, wrong: "true" },
    integer: { right: 3, wrong: 1.5 },
    object: { right: { any: [1, null] }, wrong: [] },
    stringRecord: { right: { a: "b" }, wrong: { a: 1 } },
    stringList: { right: ["a"], wrong: ["a", 1] },
    list: { right: [{ type: "x" }], wrong: {} },
    booleanOrInteger: { right: 5, wrong: "5" },
  };
const settingsByType = Object.entries(PACKAGE_SETTINGS).flatMap(
  ([type, keys]) => keys.map((key) => [key, type as SettingType] as const),
);

/** An entry that uses every key `acceptedProviderEntry` recognizes. */
const completeEntry = {
  name: "Actualyze",
  package: "aisdk:@ai-sdk/openai-compatible",
  env: ["ACTUALYZE_API_KEY"],
  headers: { "x-team": "t" },
  body: { any: [1, { x: null }] },
  discovery: { format: "litellm", path: "/v1/model/info" },
  settings: {
    ...Object.fromEntries(
      settingsByType.map(([key, type]) => [key, SETTING_VALUES[type].right]),
    ),
    baseURL: BASE,
    apiKey: "k",
    probe: ACTUALYZE_PROBE_ID,
    timeout: false,
    headerTimeout: 500,
    chunkTimeout: 1000,
    transport: "http",
    encoding: "gzip",
    compaction: { type: "native" },
    tls: { cert: "c", key: "k", passphrase: "p" },
  },
  models: {
    m: {
      modelID: "vendor/m",
      type: "realtime",
      name: "M",
      package: "aisdk:@ai-sdk/openai",
      headers: { "x-model": "m" },
      body: { a: 1 },
      limit: { context: 4096, input: 2048, output: 256 },
      releaseDate: "2026-01",
      disabled: false,
      realtime: {
        protocol: "openai",
        transports: ["webrtc", "websocket"],
        auth: "ephemeral",
      },
    },
    bare: { realtime: { protocol: "openai" } },
  },
};

/** The entry as OpenCode's own validator keeps it, `undefined` when dropped. */
function keptByOpenCode(entry: unknown): unknown {
  const result = normalize({ providers: { p: entry } });
  if (result.type !== "normalized") return undefined;
  return (result.encoded.providers as Record<string, unknown>).p;
}

describe("acceptedProviderEntry", () => {
  it("accepts an entry that uses every recognized key correctly, as OpenCode does", () => {
    expect(acceptedProviderEntry(completeEntry)).toBe(true);
    expect(keptByOpenCode(completeEntry)).toEqual(completeEntry);
  });

  it.each([
    ["no optional key", {}],
    ["discovery without a path", { discovery: { format: "openai" } }],
    ["openrouter discovery", { discovery: { format: "openrouter" } }],
    ["a boolean logprobs", { settings: { logprobs: true } }],
    ["a baseURL with a bare $", { settings: { baseURL: `${BASE}/$x` } }],
    ["a header with other braces", { headers: { "x-team": "{identity}" } }],
  ])("accepts an entry with %s", (_name, entry) => {
    expect(acceptedProviderEntry(entry)).toBe(true);
  });

  it.each<[string, unknown]>([
    ["a non-object entry", []],
    ["a non-string name", { name: 1 }],
    ["a non-string item in env", { env: ["A", 1] }],
    ["a non-string header", { headers: { "x-team": 1 } }],
    ["a string timeout", { settings: { timeout: "5s" } }],
    ["an unknown transport", { settings: { transport: "grpc" } }],
    ["a compaction block without a type", { settings: { compaction: {} } }],
    ["a tls block without a key", { settings: { tls: { cert: "c" } } }],
    ["a fractional limit", { models: { m: { limit: { context: 1.5 } } } }],
    ["a malformed release date", { models: { m: { releaseDate: "2026" } } }],
    ["a non-string model type", { models: { m: { type: 1 } } }],
    ["a non-string identity", { identity: { id: "corp" } }],
    ["a discovery that is not an object", { discovery: "openai" }],
    ["an unknown discovery format", { discovery: { format: "ollama" } }],
    ["a discovery without a format", { discovery: { path: "/v1/models" } }],
    [
      "a discovery path without a leading slash",
      { discovery: { format: "openai", path: "v1/models" } },
    ],
    [
      "a discovery path that names another host",
      { discovery: { format: "openai", path: "//evil.example/v1" } },
    ],
    [
      "a discovery path with a backslash",
      { discovery: { format: "openai", path: "/\\evil.example" } },
    ],
    [
      "a discovery path with whitespace",
      { discovery: { format: "openai", path: "/v1/ models" } },
    ],
    [
      "a realtime block without a protocol",
      { models: { m: { realtime: { auth: "none" } } } },
    ],
    [
      "a non-string realtime protocol",
      { models: { m: { realtime: { protocol: 1 } } } },
    ],
    [
      "an unknown realtime transport",
      { models: { m: { realtime: { protocol: "p", transports: ["sse"] } } } },
    ],
    [
      "realtime transports that are not a list",
      { models: { m: { realtime: { protocol: "p", transports: "webrtc" } } } },
    ],
    [
      "an unknown realtime auth",
      { models: { m: { realtime: { protocol: "p", auth: "basic" } } } },
    ],
  ])("refuses %s, which OpenCode drops", (_name, entry) => {
    expect(acceptedProviderEntry(entry)).toBe(false);
    expect(keptByOpenCode(entry)).toBeUndefined();
  });

  it.each<[string, unknown]>([
    ["the entry", { future: true }],
    ["settings", { settings: { future: true } }],
    ["tls", { settings: { tls: { cert: "c", key: "k", future: true } } }],
    [
      "compaction",
      { settings: { compaction: { type: "native", future: true } } },
    ],
    ["discovery", { discovery: { format: "openai", future: true } }],
    ["a model", { models: { m: { future: true } } }],
    ["limit", { models: { m: { limit: { future: 1 } } } }],
    ["realtime", { models: { m: { realtime: { protocol: "p", future: 1 } } } }],
    ["the entry, named like an Object member", { toString: "x" }],
  ])("refuses an unknown key in %s", (_level, entry) => {
    expect(acceptedProviderEntry(entry)).toBe(false);
  });

  it.each<[string, unknown]>([
    ["canonical", { canonical: "openai" }],
    ["compatibility", { compatibility: {} }],
    ["a cache block", { settings: { cache: {} } }],
    ["a model's family", { models: { m: { family: "gpt" } } }],
    ["a model's settings", { models: { m: { settings: {} } } }],
    ["a model's cost", { models: { m: { cost: [] } } }],
  ])(
    "refuses %s, which OpenCode validates and startup does not",
    (_name, entry) => {
      expect(acceptedProviderEntry(entry)).toBe(false);
    },
  );

  it.each<[string, unknown]>([
    ["an identity", { identity: "corp" }],
    [
      "an identity's token in a header",
      { headers: { "x-token": "Bearer {identity:corp}" } },
    ],
    [
      "headers in settings",
      { settings: { headers: { authorization: "Bearer x" } } },
    ],
    [
      "a variable in the baseURL",
      { settings: { baseURL: "https://${HOST}/v1" } },
    ],
  ])(
    "refuses %s, which OpenCode keeps but can use in place of the key or address as written",
    (_name, entry) => {
      expect(acceptedProviderEntry(entry)).toBe(false);
      expect(keptByOpenCode(entry)).toEqual(entry);
    },
  );

  it.each<[string, unknown]>([
    ["apiKey", 1],
    ["baseURL", 1],
    ["probe", true],
    ...settingsByType.map(([key, type]): [string, unknown] => [
      key,
      SETTING_VALUES[type].wrong,
    ]),
  ])(
    "refuses the setting %s with the value %j, though OpenCode takes any JSON there",
    (key, value) => {
      const entry = { settings: { [key]: value } };
      expect(acceptedProviderEntry(entry)).toBe(false);
      expect(keptByOpenCode(entry)).toEqual(entry);
    },
  );
});

describe("acceptedProviderEntry against OpenCode's validator", () => {
  // `parseJsonc` never yields a `__proto__` key, so an entry cannot hold one.
  const json = fc
    .jsonValue({ maxDepth: 2 })
    .filter((value) => !JSON.stringify(value).includes('"__proto__"'));
  const text = fc.string({ maxLength: 6 });
  const strings = fc.dictionary(fc.constantFrom("a", "x-b"), text);
  const object = fc.dictionary(fc.constantFrom("a", "b"), json);
  const timeout = fc.oneof(fc.constant(false), fc.integer(), fc.double());
  const some = <T>(fields: { [K in keyof T]: fc.Arbitrary<T[K]> }) =>
    fc.record(fields, { requiredKeys: [] });

  const settingValues: Record<SettingType, fc.Arbitrary<unknown>> = {
    string: text,
    boolean: fc.boolean(),
    integer: fc.maxSafeInteger(),
    object,
    stringRecord: strings,
    stringList: fc.array(text, { maxLength: 2 }),
    list: fc.array(json, { maxLength: 2 }),
    booleanOrInteger: fc.oneof(fc.boolean(), fc.maxSafeInteger()),
  };
  const packageSetting = fc
    .constantFrom(...settingsByType)
    .chain(([key, type]) => fc.tuple(fc.constant(key), settingValues[type]));
  const validSettings = fc
    .tuple(
      fc
        .array(packageSetting, { maxLength: 4 })
        .map((pairs) => Object.fromEntries(pairs)),
      some({
        baseURL: fc.constantFrom(BASE, "https://host.example/v1", ""),
        apiKey: text,
        probe: text,
        timeout,
        headerTimeout: timeout,
        chunkTimeout: timeout,
        compaction: fc.record({ type: fc.constantFrom("summary", "native") }),
        transport: fc.constantFrom("http", "websocket"),
        encoding: fc.constantFrom("zstd", "gzip", "none"),
        tls: fc.record(
          { cert: text, key: text, passphrase: text },
          { requiredKeys: ["cert", "key"] },
        ),
      }),
    )
    .map(([options, named]) => ({ ...options, ...named }));
  const validModel = some({
    modelID: text,
    type: fc.oneof(fc.constantFrom("chat", "realtime"), text),
    name: text,
    package: text,
    releaseDate: fc.constantFrom("2026-01", "2026-01-31", "2026-99"),
    headers: strings,
    body: object,
    disabled: fc.boolean(),
    limit: some({
      context: fc.maxSafeInteger(),
      input: fc.maxSafeInteger(),
      output: fc.maxSafeInteger(),
    }),
    realtime: fc.record(
      {
        protocol: text,
        transports: fc.array(fc.constantFrom("webrtc", "websocket"), {
          maxLength: 2,
        }),
        auth: fc.constantFrom("ephemeral", "none", "direct"),
      },
      { requiredKeys: ["protocol"] },
    ),
  });
  const validEntry = some({
    name: text,
    env: fc.array(text, { maxLength: 2 }),
    package: text,
    settings: validSettings,
    headers: strings,
    body: object,
    discovery: fc.record(
      {
        format: fc.constantFrom("openai", "openrouter", "litellm"),
        path: fc.constantFrom("/", "/v1/models", "/v1/model/info?a=b"),
      },
      { requiredKeys: ["format"] },
    ),
    models: fc.dictionary(fc.constantFrom("m", "n"), validModel),
  });

  const under = (parent: readonly string[], keys: readonly string[]) =>
    fc
      .constantFrom("future", "toString", ...keys)
      .map((key) => [...parent, key]);
  /** A place in an entry, each nesting level equally likely. */
  const places = fc.oneof(
    under(
      [],
      [...Object.keys(completeEntry), "canonical", "compatibility", "identity"],
    ),
    under(
      ["settings"],
      [...Object.keys(completeEntry.settings), "cache", "headers"],
    ),
    under(["settings", "tls"], ["cert", "key", "passphrase"]),
    under(["settings", "compaction"], ["type"]),
    under(["discovery"], ["format", "path"]),
    under(["models"], ["m"]),
    under(
      ["models", "m"],
      [
        ...Object.keys(completeEntry.models.m),
        "family",
        "settings",
        "capabilities",
        "variants",
        "cost",
      ],
    ),
    under(["models", "m", "limit"], ["context", "input", "output"]),
    under(["models", "m", "realtime"], ["protocol", "transports", "auth"]),
  );
  /** Values that are valid for one key and near misses for the others. */
  const nearMisses = fc.constantFrom<unknown>(
    null,
    true,
    false,
    0,
    -1,
    1.5,
    2 ** 53,
    "",
    "5s",
    "native",
    "websocket",
    "gzip",
    "openai",
    "ephemeral",
    "/v1/models",
    "//evil.example/v1",
    "/\\evil.example",
    "/v1/ models",
    "2026",
    "2026-01-31",
    [],
    ["webrtc"],
    ["sse"],
    [1],
    {},
    { type: "summary" },
    { type: "other" },
    { cert: "c" },
    { cert: "c", key: "k" },
    { format: "openai" },
    { path: "/v1/models" },
    { protocol: "p" },
    { m: null },
  );
  const change = fc.record({
    path: places,
    // Serializing the entry leaves out a key whose value is undefined.
    value: fc.oneof(
      { weight: 3, arbitrary: nearMisses },
      json,
      fc.constant(undefined),
    ),
  });
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const setAt = (
    parent: unknown,
    [key, ...rest]: readonly string[],
    value: unknown,
  ): unknown => {
    if (key === undefined) return value;
    const fields = isObject(parent) ? parent : {};
    const child = Object.hasOwn(fields, key) ? fields[key] : undefined;
    return { ...fields, [key]: setAt(child, rest, value) };
  };
  /** A valid entry with up to two values replaced, added or removed. */
  const entries = fc
    .tuple(validEntry, fc.array(change, { maxLength: 2 }))
    .map(([entry, changes]) =>
      changes.reduce<unknown>(
        (result, { path: at, value }) => setAt(result, at, value),
        entry,
      ),
    )
    // Entries come from parsed JSON, which holds no NaN or infinite number.
    .map((entry) => JSON.parse(JSON.stringify(entry)) as unknown);

  it("keeps every entry startup accepts, unchanged", async () => {
    const runs = 1000;
    let accepted = 0;
    let dropped = 0;
    await fc.assert(
      fc.property(entries, (entry) => {
        const kept = keptByOpenCode(entry);
        if (kept === undefined) dropped += 1;
        if (!acceptedProviderEntry(entry)) return;
        accepted += 1;
        expect(kept).toEqual(entry);
      }),
      { numRuns: runs },
    );
    expect(accepted).toBeGreaterThan(runs / 5);
    expect(dropped).toBeGreaterThan(runs / 20);
  });
});

describe("pathKind", () => {
  it("tells a missing path from one that cannot be checked", () => {
    expect(pathKind(path.join(root, "nothing"))).toBe("missing");
    expect(pathKind(cwd)).toBe("directory");
    fsControl.denied = cwd;
    expect(pathKind(cwd)).toBe("unknown");
  });
});

describe("substitute", () => {
  it("replaces {env:NAME} and {file:path} anywhere in the text, a file path relative to the document's directory", () => {
    writeFileSync(path.join(cwd, "key.txt"), "from-file\n");
    const text =
      '{"baseURL": "https://{env:HOST}/openai/v1", "apiKey": "pre-{file:key.txt}"}';
    const result = substitute(text, cwd, { HOST: "h.example" });
    expect(result.certain).toBe(true);
    expect(JSON.parse(result.text)).toEqual({
      baseURL: "https://h.example/openai/v1",
      apiKey: "pre-from-file",
    });
  });

  it("substitutes a missing variable or an unreadable file as the empty string and leaves a token on a comment line alone", () => {
    const text =
      '{\n  // {file:nothing.txt}\n  "a": "{env:MISSING}", "b": "{file:nothing.txt}"\n}';
    expect(parseJsonc(substitute(text, cwd, {}).text)).toEqual({
      ok: true,
      value: { a: "", b: "" },
    });
  });

  it("leaves a {file:} token from an environment value literal when the document holds none", () => {
    writeFileSync(path.join(cwd, "url.txt"), BASE);
    const value = "{file:url.txt}";
    expect(substitute('{"a": "{env:V}"}', cwd, { V: value })).toEqual({
      text: `{"a": "${value}"}`,
      certain: true,
    });
    expect(
      JSON.parse(
        substitute('{"a": "{env:V}", "b": "{file:none}"}', cwd, { V: value })
          .text,
      ),
    ).toEqual({ a: BASE, b: "" });
  });

  it("escapes a value on the second pass when the first one certainly fails to parse", () => {
    const text = '{"a": "{env:P}"}';
    const result = substitute(text, cwd, { P: 'C:\\x "q"' });
    expect(result.certain).toBe(true);
    expect(JSON.parse(result.text)).toEqual({ a: 'C:\\x "q"' });
  });

  it("is not certain which pass OpenCode uses when the first one fails only on text jsonc-parser may read differently", () => {
    expect(substitute('{"a": "{env:P}"}', cwd, { P: 'x"\ufeff' }).certain).toBe(
      false,
    );
  });
});

describe("readConfiguration", () => {
  const order = (configuration: ReturnType<typeof readConfiguration>) =>
    configuration.documents.map((d) => Object.keys(d.providers)[0]);

  it("folds global, OPENCODE_CONFIG, parent and project files, parent and project .opencode, OPENCODE_CONFIG_CONTENT and the system directory in OpenCode's order", () => {
    write(
      path.join(configHome, "opencode", "opencode.json"),
      providerJSON("g", {}),
    );
    const explicit = path.join(root, "explicit.json");
    write(explicit, providerJSON("e", {}));
    // `root` is the project directory's parent.
    write(path.join(root, "opencode.json"), providerJSON("parent", {}));
    write(path.join(root, "opencode.jsonc"), providerJSON("parent-c", {}));
    write(path.join(cwd, "opencode.json"), providerJSON("p", {}));
    write(
      path.join(root, ".opencode", "opencode.json"),
      providerJSON("parent-dot", {}),
    );
    write(
      path.join(cwd, ".opencode", "opencode.jsonc"),
      `// jsonc\n${providerJSON("d", {})}`,
    );
    write(path.join(system, "opencode.json"), providerJSON("s", {}));
    const configuration = readConfiguration(
      sources({
        OPENCODE_CONFIG: explicit,
        OPENCODE_CONFIG_CONTENT: providerJSON("c", {}),
      }),
    );
    expect(order(configuration)).toEqual([
      "g",
      "e",
      "parent",
      "parent-c",
      "p",
      "parent-dot",
      "d",
      "c",
      "s",
    ]);
    expect(configuration.unfolded).toEqual(new Set());
  });

  it("reads the global directory from OPENCODE_CONFIG_DIR instead of the XDG one", () => {
    write(
      path.join(configHome, "opencode", "opencode.json"),
      providerJSON("xdg", {}),
    );
    const custom = path.join(root, "custom-config");
    write(path.join(custom, "opencode.json"), providerJSON("custom", {}));
    expect(
      order(readConfiguration(sources({ OPENCODE_CONFIG_DIR: custom }))),
    ).toEqual(["custom"]);
  });

  it("reads no project, parent or overlay source when project configuration is disabled, OPENCODE_CONFIG_PROJECT_DISABLE taking precedence", () => {
    write(path.join(root, "opencode.json"), providerJSON("parent", {}));
    write(path.join(cwd, "opencode.json"), providerJSON("p", {}));
    write(path.join(cwd, ".opencode", "opencode.json"), providerJSON("d", {}));
    write(overlayFile(), providerJSON("o", {}));
    const disabled = readConfiguration(
      sources({ OPENCODE_DISABLE_PROJECT_CONFIG: "true" }),
    );
    expect(order(disabled)).toEqual([]);
    expect(disabled.unfolded).toEqual(new Set());
    expect(
      order(
        readConfiguration(
          sources({
            OPENCODE_CONFIG_PROJECT_DISABLE: "0",
            OPENCODE_DISABLE_PROJECT_CONFIG: "1",
          }),
        ),
      ),
    ).toEqual(["parent", "p", "d"]);
  });

  it("does not read the global directory a second time as a parent's .opencode, nor walk the parents of a project that is the global directory", () => {
    const globalDirectory = path.join(root, ".opencode");
    write(path.join(globalDirectory, "opencode.json"), providerJSON("g", {}));
    write(path.join(root, "opencode.json"), providerJSON("parent", {}));
    write(path.join(cwd, "opencode.json"), providerJSON("p", {}));
    expect(
      order(
        readConfiguration(sources({ OPENCODE_CONFIG_DIR: globalDirectory })),
      ),
    ).toEqual(["g", "parent", "p"]);
    expect(
      order(
        readConfiguration({
          ...sources({ OPENCODE_CONFIG_DIR: globalDirectory }),
          cwd: globalDirectory,
        }),
      ),
    ).toEqual(["g"]);
  });

  it("names the providers the project's own overlay sets or disables, a V1 provider block sets, or a schema could reject as unfolded", () => {
    write(
      overlayFile(PROJECT_ID, "opencode.jsonc"),
      `// overlay\n${JSON.stringify({
        providers: { actualyze: { settings: { baseURL: BASE } } },
        disabled_providers: ["off", "google-vertex-anthropic"],
      })}`,
    );
    write(overlayFile("another-project"), providerJSON("elsewhere", {}));
    write(
      path.join(cwd, "opencode.json"),
      JSON.stringify({
        provider: { "azure-cognitive-services": {}, other: {} },
        providers: { typed: { settings: { timeout: "5s" } } },
      }),
    );
    expect(readConfiguration(sources()).unfolded).toEqual(
      new Set(["actualyze", "off", "google-vertex", "azure", "other", "typed"]),
    );
  });

  it("reads no overlay for the global project and marks every provider unfolded without a usable project ID", () => {
    write(overlayFile("global"), providerJSON("actualyze", {}));
    expect(
      readConfiguration({ ...sources(), projectID: "global" }).unfolded,
    ).toEqual(new Set());
    for (const projectID of [undefined, "", "..", "a/b"])
      expect(readConfiguration({ ...sources(), projectID }).unfolded).toBe(
        "all",
      );
  });

  it("marks every provider unfolded on a host whose fold differs", () => {
    expect(
      readConfiguration({
        ...sources(),
        app: { name: "cli", version: "2.4.4" },
      }).unfolded,
    ).toBe("all");
  });

  it.each([
    ["win32", "2.4.5", false],
    ["win32", "2.5.1", false],
    ["win32", "2.6.0-beta.1", true],
    ["win32", "2.6.0", true],
    ["darwin", "2.6.0", false],
    ["linux", "2.6.0", false],
  ] as const)(
    "on %s with OpenCode %s, marks every provider unfolded: %s",
    (platform, version, all) => {
      expect(
        readConfiguration({
          ...sources(),
          platform,
          app: { name: "cli", version },
        }).unfolded,
      ).toEqual(all ? "all" : new Set());
    },
  );

  it("takes the platform from the process when the sources name none", () => {
    const platform = vi.spyOn(process, "platform", "get");
    try {
      const unfoldedOn = (value: NodeJS.Platform) => {
        platform.mockReturnValue(value);
        return readConfiguration({
          ...sources(),
          app: { name: "cli", version: "2.6.0" },
        }).unfolded;
      };
      expect(unfoldedOn("win32")).toBe("all");
      expect(unfoldedOn("linux")).toEqual(new Set());
    } finally {
      platform.mockRestore();
    }
  });

  it("marks every provider unfolded when a managed preference plist exists, the overlay or a source file does not parse", () => {
    write(plist, "<plist/>");
    expect(readConfiguration(sources()).unfolded).toBe("all");
    rmSync(plist);
    write(overlayFile(), "{ not json");
    expect(readConfiguration(sources()).unfolded).toBe("all");
    rmSync(path.join(configHome, "opencode", "project"), { recursive: true });
    write(path.join(cwd, "opencode.json"), "{ not json");
    write(
      path.join(configHome, "opencode", "opencode.json"),
      JSON.stringify({ model: "x" }),
    );
    expect(readConfiguration(sources())).toEqual({
      documents: [
        { providers: {}, disabled: [], legacy: [], rejected: [], policies: [] },
      ],
      unfolded: "all",
    });
  });

  it("marks every provider unfolded when a source directory or the plist cannot be checked", () => {
    expect(readConfiguration(sources()).unfolded).toEqual(new Set());
    for (const denied of [
      system,
      path.join(cwd, ".opencode"),
      path.dirname(overlayFile()),
      plist,
    ]) {
      fsControl.denied = denied;
      expect(readConfiguration(sources()).unfolded, denied).toBe("all");
    }
  });
});

describe("readConfiguredEntries", () => {
  it("keeps only an entry with the Actualyze probe, an http(s) baseURL and an apiKey", () => {
    const content = JSON.stringify({
      providers: {
        actualyze: {
          settings: { baseURL: BASE, apiKey: "k1", probe: ACTUALYZE_PROBE_ID },
        },
        "actualyze-claude": { settings: { baseURL: BASE, apiKey: "k1" } },
        auto: { settings: { baseURL: BASE, apiKey: "k1", probe: "auto" } },
        nokey: { settings: { baseURL: BASE, probe: ACTUALYZE_PROBE_ID } },
        badurl: {
          settings: {
            baseURL: "ftp://x",
            apiKey: "k",
            probe: ACTUALYZE_PROBE_ID,
          },
        },
        emptykey: {
          settings: {
            baseURL: BASE,
            apiKey: "{env:UNSET}",
            probe: ACTUALYZE_PROBE_ID,
          },
        },
      },
    });
    expect(
      readConfiguredEntries(sources({ OPENCODE_CONFIG_CONTENT: content })),
    ).toEqual<ConfiguredEntry[]>([
      {
        providerID: "actualyze",
        baseURL: BASE,
        apiKey: "k1",
        probe: ACTUALYZE_PROBE_ID,
        confirmed: true,
      },
    ]);
  });

  it("resolves each document's substitutions against that document's own directory", () => {
    writeFileSync(path.join(configHome, "opencode", "key.txt"), "global-key\n");
    writeFileSync(path.join(cwd, "endpoint.txt"), `${BASE}\n`);
    writeFileSync(
      path.join(configHome, "opencode", "opencode.json"),
      providerJSON("actualyze", {
        baseURL: "http://global/v1",
        apiKey: "{file:key.txt}",
        probe: ACTUALYZE_PROBE_ID,
      }),
    );
    writeFileSync(
      path.join(cwd, "opencode.json"),
      providerJSON("actualyze", { baseURL: "{file:endpoint.txt}" }),
    );
    expect(readConfiguredEntries(sources())).toEqual([
      {
        providerID: "actualyze",
        baseURL: BASE,
        apiKey: "global-key",
        probe: ACTUALYZE_PROBE_ID,
        confirmed: true,
      },
    ]);
  });

  it("lets a later source override an earlier one key by key and carries the headers and accepts a trailing comma", () => {
    writeFileSync(
      path.join(configHome, "opencode", "opencode.json"),
      providerJSON(
        "actualyze",
        {
          baseURL: "http://global/v1",
          apiKey: "global-key",
          probe: ACTUALYZE_PROBE_ID,
        },
        { headers: { "x-team": "t" } },
      ),
    );
    writeFileSync(
      path.join(cwd, "opencode.json"),
      `{ "providers": { "actualyze": { "settings": { "baseURL": "${BASE}", }, }, }, }`,
    );
    expect(readConfiguredEntries(sources())).toEqual([
      {
        providerID: "actualyze",
        baseURL: BASE,
        apiKey: "global-key",
        probe: ACTUALYZE_PROBE_ID,
        headers: { "x-team": "t" },
        confirmed: true,
      },
    ]);
  });

  it.each<
    [
      string,
      (Record<string, string> | undefined)[],
      Record<string, string> | undefined,
    ]
  >([
    [
      "adds a later file's header to an earlier file's",
      [{ authorization: "Bearer a" }, undefined, { "x-team": "t" }],
      { authorization: "Bearer a", "x-team": "t" },
    ],
    [
      "replaces a header a later file names in another case",
      [{ Authorization: "a", "x-team": "t" }, { authorization: "b" }, {}],
      { authorization: "b", "x-team": "t" },
    ],
    [
      "keeps the last of three values for one name",
      [{ "X-A": "1", "x-b": "1" }, { "x-a": "2" }, { "X-a": "3" }],
      { "X-a": "3", "x-b": "1" },
    ],
    [
      "keeps an earlier file's headers when later files set none",
      [{ "x-a": "1" }, {}, undefined],
      { "x-a": "1" },
    ],
    ["lists none when every file's headers are empty", [{}, {}, {}], undefined],
  ])("%s, as OpenCode merges them", (_name, files, expected) => {
    const explicit = path.join(root, "explicit.json");
    const names = [
      path.join(configHome, "opencode", "opencode.json"),
      explicit,
      path.join(cwd, "opencode.json"),
    ];
    names.forEach((file, index) =>
      write(
        file,
        providerJSON(
          "actualyze",
          { baseURL: BASE, apiKey: "k", probe: ACTUALYZE_PROBE_ID },
          { headers: files[index] },
        ),
      ),
    );
    const [entry] = readConfiguredEntries(
      sources({ OPENCODE_CONFIG: explicit }),
    );
    expect(entry?.confirmed).toBe(true);
    expect(entry?.headers).toEqual(expected);
    const byOpenCode = files.reduce<Record<string, string> | undefined>(
      (merged, headers) => mergeHeaders(merged, headers),
      undefined,
    );
    expect(entry?.headers ?? {}).toEqual(byOpenCode);
  });

  it("leaves out a provider named in disabled_providers by any document, under its V1 name too, and the never-probed ids", () => {
    writeFileSync(
      path.join(configHome, "opencode", "opencode.json"),
      JSON.stringify({
        disabled_providers: ["actualyze", "azure-cognitive-services"],
      }),
    );
    const content = JSON.stringify({
      providers: {
        actualyze: {
          settings: { baseURL: BASE, apiKey: "k", probe: ACTUALYZE_PROBE_ID },
        },
        azure: {
          settings: { baseURL: BASE, apiKey: "k", probe: ACTUALYZE_PROBE_ID },
        },
        vllm: {
          settings: { baseURL: BASE, apiKey: "k", probe: ACTUALYZE_PROBE_ID },
        },
        "actualyze-stage": {
          settings: { baseURL: BASE, apiKey: "k", probe: ACTUALYZE_PROBE_ID },
        },
      },
    });
    expect(
      readConfiguredEntries(sources({ OPENCODE_CONFIG_CONTENT: content })).map(
        (e) => e.providerID,
      ),
    ).toEqual(["actualyze-stage"]);
  });

  it("lets the project file override the OPENCODE_CONFIG file, as the host does", () => {
    const explicit = path.join(root, "explicit.json");
    writeFileSync(
      explicit,
      providerJSON("actualyze", {
        baseURL: "http://stage/v1",
        apiKey: "k",
        probe: ACTUALYZE_PROBE_ID,
      }),
    );
    writeFileSync(
      path.join(cwd, "opencode.json"),
      providerJSON("actualyze", { baseURL: BASE }),
    );
    expect(
      readConfiguredEntries(sources({ OPENCODE_CONFIG: explicit }))[0]?.baseURL,
    ).toBe(BASE);
  });

  it("confirms only the entries no unfolded source could set", () => {
    write(
      path.join(configHome, "opencode", "project", "abc", "opencode.json"),
      providerJSON("actualyze", { baseURL: "http://overlay/v1" }),
    );
    const content = JSON.stringify({
      providers: {
        actualyze: {
          settings: { baseURL: BASE, apiKey: "k", probe: ACTUALYZE_PROBE_ID },
        },
        "actualyze-stage": {
          settings: { baseURL: BASE, apiKey: "k", probe: ACTUALYZE_PROBE_ID },
        },
      },
    });
    expect(
      readConfiguredEntries(sources({ OPENCODE_CONFIG_CONTENT: content })).map(
        (e) => [e.providerID, e.confirmed],
      ),
    ).toEqual([
      ["actualyze", false],
      ["actualyze-stage", true],
    ]);
  });

  it("confirms an entry that uses every recognized key correctly", () => {
    write(
      path.join(cwd, "opencode.json"),
      JSON.stringify({ providers: { actualyze: completeEntry } }),
    );
    expect(readConfiguredEntries(sources())).toEqual([
      {
        providerID: "actualyze",
        baseURL: BASE,
        apiKey: "k",
        probe: ACTUALYZE_PROBE_ID,
        headers: { "x-team": "t" },
        confirmed: true,
      },
    ]);
  });

  it.each([
    ["2.5.1", true],
    ["2.6.0", false],
  ])(
    "on Windows with OpenCode %s, lists the entry with confirmed %s",
    (version, confirmed) => {
      write(path.join(cwd, "opencode.json"), actualyzeAt(BASE));
      expect(
        readConfiguredEntries({
          ...sources(),
          platform: "win32",
          app: { name: "cli", version },
        }),
      ).toEqual([
        {
          providerID: "actualyze",
          baseURL: BASE,
          apiKey: "k",
          probe: ACTUALYZE_PROBE_ID,
          confirmed,
        },
      ]);
    },
  );
});

describe("startup from the configuration files", () => {
  const SUPERSEDED = "http://127.0.0.1:9/superseded/v1";

  it("on a cold start, sends the key only to the base URL a later source puts in place of an earlier one", async () => {
    write(
      path.join(configHome, "opencode", "opencode.json"),
      actualyzeAt(SUPERSEDED),
    );
    write(path.join(cwd, "opencode.json"), actualyzeAt(SUPERSEDED));
    // A parent's .opencode outranks the project's own opencode.json, and the
    // system directory outranks every other file.
    write(
      path.join(root, ".opencode", "opencode.json"),
      providerJSON("actualyze", { baseURL: "http://127.0.0.1:9/parent/v1" }),
    );
    write(
      path.join(system, "opencode.json"),
      providerJSON("actualyze", { baseURL: BASE }),
    );
    const discover = vi.fn(
      async (
        _target: DiscoveryTarget,
        _signal: AbortSignal,
      ): Promise<DiscoveryResult> => ({
        ok: true,
        inventory: {
          modelListAttempt: "ready",
          probeAttempt: "complete",
          models: [{ id: "gpt-4o" }],
          completedAt: "2026-11-10T00:00:00.000Z",
        },
      }),
    );
    const outcomes = await startupDiscovery({
      entries: readConfiguredEntries(sources()),
      store: createStore(),
      state: createTransformState(),
      timeoutMs: 5000,
      discover,
    });
    expect(outcomes).toEqual([
      { providerID: "actualyze", source: "discovered" },
    ]);
    expect(discover.mock.calls.map((call) => call[0])).toEqual([
      {
        providerID: "actualyze",
        baseURL: BASE,
        apiKey: "k",
        probe: ACTUALYZE_PROBE_ID,
      },
    ]);
  });

  it.each([
    ["path", "http://127.0.0.1:9/${SCOUT_PART}/v1", "openai"],
    ["host", "http://${SCOUT_PART}/openai/v1", "127.0.0.1:9"],
    ["whole origin", "${SCOUT_PART}/openai/v1", "http://127.0.0.1:9"],
  ])(
    "with a placeholder in the %s, serves the inventory the refresher stored and sends no request",
    async (_label, baseURL, SCOUT_PART) => {
      write(path.join(cwd, "opencode.json"), actualyzeAt(baseURL));
      const entries = readConfiguredEntries(sources({ SCOUT_PART }));
      expect(entries.map((entry) => entry.baseURL)).toEqual([BASE]);
      const start = async (store: ReturnType<typeof createStore>) => {
        const state = createTransformState();
        const outcomes = await startupDiscovery({
          entries,
          store,
          state,
          timeoutMs: 5000,
        });
        return { outcomes, state };
      };

      const { keys } = eligibleTarget(
        {
          id: "actualyze",
          integrationID: "actualyze",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL, apiKey: "k", probe: ACTUALYZE_PROBE_ID },
        },
        new Set(),
        { SCOUT_PART },
      )!;
      const stored: Binding = {
        ...keys,
        providerID: "actualyze",
        credential: "settings",
        inventory: {
          modelListAttempt: "ready",
          probeAttempt: "complete",
          models: [{ id: "gpt-4o" }],
          completedAt: "2026-11-10T00:00:00.000Z",
        },
      };
      const store = createStore();
      store.seed(stored);
      const warm = await start(store);
      expect(warm.outcomes).toEqual([
        { providerID: "actualyze", source: "stored" },
      ]);
      expect(warm.state.active.get("actualyze")).toBe(stored);

      const cold = await start(createStore());
      expect(cold.outcomes).toEqual([
        { providerID: "actualyze", source: "skipped", reason: "unconfirmed" },
      ]);
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it("sends an entry's Authorization header in place of its key", async () => {
    write(
      path.join(cwd, "opencode.json"),
      providerJSON(
        "actualyze",
        { baseURL: BASE, apiKey: "k", probe: ACTUALYZE_PROBE_ID },
        { headers: { authorization: "Bearer gateway" } },
      ),
    );
    mockFetch.mockImplementation(async () =>
      Response.json({
        object: "list",
        data: [{ id: "gpt-4o", object: "model", owned_by: "actualyze" }],
      }),
    );
    const outcomes = await startupDiscovery({
      entries: readConfiguredEntries(sources()),
      store: createStore(),
      state: createTransformState(),
      timeoutMs: 5000,
    });
    expect(outcomes).toEqual([
      { providerID: "actualyze", source: "discovered" },
    ]);
    expect(mockFetch.mock.calls[0][0]).toBe(`${BASE}/models`);
    for (const [, init] of mockFetch.mock.calls as [string, RequestInit][])
      expect([...new Headers(init.headers)]).toEqual([
        ["authorization", "Bearer gateway"],
      ]);
  });

  it.each([
    [
      "a later file ends in an unterminated block comment",
      () =>
        write(
          path.join(cwd, ".opencode", "opencode.json"),
          `${providerJSON("actualyze", { baseURL: "http://127.0.0.1:9/dot/v1" })} /*`,
        ),
    ],
    [
      "a later entry for the provider could be rejected by the host's schema",
      () =>
        write(
          path.join(cwd, ".opencode", "opencode.json"),
          providerJSON("actualyze", {
            baseURL: "http://127.0.0.1:9/dot/v1",
            timeout: "5s",
          }),
        ),
    ],
    [
      "a later entry's body holds a number that overflows to infinity",
      () =>
        write(
          path.join(cwd, ".opencode", "opencode.json"),
          `{"providers": {"actualyze": {"settings": {"baseURL": "http://127.0.0.1:9/dot/v1"}, "body": {"n": 1e999}}}}`,
        ),
    ],
  ])("sends no request when %s", async (_name, arrange) => {
    write(path.join(cwd, "opencode.json"), actualyzeAt(BASE));
    arrange();
    const discover = vi.fn();
    const outcomes = await startupDiscovery({
      entries: readConfiguredEntries(sources()),
      store: createStore(),
      state: createTransformState(),
      timeoutMs: 5000,
      discover,
    });
    expect(outcomes.map((o) => o.source)).toEqual(["skipped"]);
    expect(discover).not.toHaveBeenCalled();
  });

  describe("with an entry OpenCode may drop or use differently", () => {
    const OTHER = "http://127.0.0.1:9/other/v1";
    const global = () => path.join(configHome, "opencode", "opencode.json");
    const project = () => path.join(cwd, "opencode.json");
    const start = async (env: Record<string, string> = {}) => {
      const discover = vi.fn(
        async (
          _target: DiscoveryTarget,
          _signal: AbortSignal,
        ): Promise<DiscoveryResult> => ({
          ok: true,
          inventory: {
            modelListAttempt: "ready",
            probeAttempt: "complete",
            models: [{ id: "gpt-4o" }],
            completedAt: "2026-11-10T00:00:00.000Z",
          },
        }),
      );
      const outcomes = await startupDiscovery({
        entries: readConfiguredEntries(sources(env)),
        store: createStore(),
        state: createTransformState(),
        timeoutMs: 5000,
        discover,
      });
      return { outcomes, targets: discover.mock.calls.map(([to]) => to) };
    };
    /** What makes the entry refused: settings and other keys of the entry. */
    const refused: [
      string,
      Record<string, unknown>,
      Record<string, unknown>,
    ][] = [
      ["a malformed identity", {}, { identity: 1 }],
      ["a valid identity", {}, { identity: "corp" }],
      [
        "a discovery without a format",
        {},
        { discovery: { path: "/v1/models" } },
      ],
      [
        "a realtime block without a protocol",
        {},
        { models: { m: { realtime: { auth: "none" } } } },
      ],
      ["an unknown key", {}, { future: true }],
      [
        "an identity's token in a header",
        {},
        { headers: { "x-token": "{identity:corp}" } },
      ],
      [
        "headers in settings",
        { headers: { authorization: "Bearer other" } },
        {},
      ],
      ["a setting of the wrong type", { store: "true" }, {}],
      [
        "a variable in the address",
        { baseURL: "http://127.0.0.1:9/${SCOUT_PATH}/v1" },
        {},
      ],
    ];

    it.each(refused)(
      "sends a global entry's key nowhere when the project entry that names another address has %s",
      async (_name, settings, extra) => {
        write(global(), actualyzeAt(BASE, "global-key"));
        write(
          project(),
          providerJSON("actualyze", { baseURL: OTHER, ...settings }, extra),
        );
        const { outcomes, targets } = await start();
        expect(targets).toEqual([]);
        expect(outcomes).toEqual([
          { providerID: "actualyze", source: "skipped", reason: "unconfirmed" },
        ]);
      },
    );

    it.each(refused)(
      "sends a project entry's key nowhere when the only address is in a global entry with %s",
      async (_name, settings, extra) => {
        write(
          global(),
          providerJSON(
            "actualyze",
            {
              baseURL: OTHER,
              apiKey: "global-key",
              probe: ACTUALYZE_PROBE_ID,
              ...settings,
            },
            extra,
          ),
        );
        write(
          project(),
          providerJSON("actualyze", {
            apiKey: "project-key",
            probe: ACTUALYZE_PROBE_ID,
          }),
        );
        const { outcomes, targets } = await start();
        expect(targets).toEqual([]);
        expect(outcomes).toEqual([
          { providerID: "actualyze", source: "skipped", reason: "unconfirmed" },
        ]);
      },
    );

    describe("with a key in the environment", () => {
      /** A global entry with the key and a project entry with the address. */
      const arrange = (
        id: string,
        globalNames: string[] | undefined,
        projectNames: string[] | undefined,
      ) => {
        write(
          global(),
          providerJSON(
            id,
            { baseURL: BASE, apiKey: "global-key", probe: ACTUALYZE_PROBE_ID },
            { env: globalNames },
          ),
        );
        write(
          project(),
          providerJSON(id, { baseURL: OTHER }, { env: projectNames }),
        );
      };

      it.each<
        [
          string,
          string,
          string[] | undefined,
          string[] | undefined,
          Record<string, string>,
        ]
      >([
        [
          "a variable the project entry names",
          "corp",
          undefined,
          ["CORP_KEY"],
          { CORP_KEY: "other" },
        ],
        [
          "a variable only the global entry names",
          "corp",
          ["CORP_KEY"],
          undefined,
          { CORP_KEY: "other" },
        ],
        [
          "the first variable and the same key in the second",
          "corp",
          undefined,
          ["SPARE_KEY", "CORP_KEY"],
          { CORP_KEY: "global-key", SPARE_KEY: "other" },
        ],
        [
          "the second variable and the first is empty",
          "corp",
          undefined,
          ["CORP_KEY", "SPARE_KEY"],
          { CORP_KEY: "", SPARE_KEY: "other" },
        ],
        [
          "a variable of the project list that replaces the global one",
          "corp",
          ["CORP_KEY"],
          ["SPARE_KEY"],
          { CORP_KEY: "global-key", SPARE_KEY: "other" },
        ],
        [
          "ACTUALYZE_API_KEY, for the provider actualyze",
          "actualyze",
          undefined,
          undefined,
          { [ACTUALYZE_ENV]: "other" },
        ],
      ])(
        "sends the configured key nowhere when another key is in %s",
        async (_name, id, globalNames, projectNames, env) => {
          arrange(id, globalNames, projectNames);
          const { outcomes, targets } = await start(env);
          expect(targets).toEqual([]);
          expect(outcomes).toEqual([
            { providerID: id, source: "skipped", reason: "unconfirmed" },
          ]);
        },
      );

      it.each<
        [
          string,
          string,
          string[] | undefined,
          string[] | undefined,
          Record<string, string>,
        ]
      >([
        ["the named variable is unset", "corp", undefined, ["CORP_KEY"], {}],
        [
          "the named variable is empty",
          "corp",
          undefined,
          ["CORP_KEY"],
          { CORP_KEY: "" },
        ],
        [
          "the named variable holds the same key",
          "corp",
          undefined,
          ["CORP_KEY"],
          { CORP_KEY: "global-key" },
        ],
        [
          "the first variable holds the same key and the second another",
          "corp",
          undefined,
          ["CORP_KEY", "SPARE_KEY"],
          { CORP_KEY: "global-key", SPARE_KEY: "other" },
        ],
        [
          "only a variable of the replaced global list holds another key",
          "corp",
          ["CORP_KEY"],
          ["SPARE_KEY"],
          { CORP_KEY: "other" },
        ],
        [
          "ACTUALYZE_API_KEY holds the same key",
          "actualyze",
          undefined,
          undefined,
          { [ACTUALYZE_ENV]: "global-key" },
        ],
        [
          "ACTUALYZE_API_KEY holds another key and actualyze has an empty list",
          "actualyze",
          undefined,
          [],
          { [ACTUALYZE_ENV]: "other" },
        ],
        [
          "ACTUALYZE_API_KEY holds another key and the provider is not actualyze",
          "corp",
          undefined,
          undefined,
          { [ACTUALYZE_ENV]: "other" },
        ],
      ])(
        "still discovers the entry when %s",
        async (_name, id, globalNames, projectNames, env) => {
          arrange(id, globalNames, projectNames);
          const { targets } = await start(env);
          expect(targets).toEqual([
            {
              providerID: id,
              baseURL: OTHER,
              apiKey: "global-key",
              probe: ACTUALYZE_PROBE_ID,
            },
          ]);
        },
      );
    });

    describe("with policies", () => {
      type Policies = Parameters<typeof decision>[0];
      type Layer = "global" | "project" | "overlay" | "system";
      const files: Record<Layer, () => string> = {
        global,
        project,
        overlay: () => overlayFile(),
        system: () => path.join(system, "opencode.json"),
      };
      const settings = {
        baseURL: BASE,
        apiKey: "global-key",
        probe: ACTUALYZE_PROBE_ID,
      };
      const allow = (resource: string, action = "provider.use") => ({
        action,
        resource,
        effect: "allow",
      });
      const deny = (resource: string, action = "provider.use") => ({
        action,
        resource,
        effect: "deny",
      });
      /** Each layer's document, with complete entries for `ids` in the global one. */
      const arrange = (
        layers: Partial<Record<Layer, Record<string, unknown>>>,
        ids: readonly string[] = ["actualyze"],
      ) => {
        const providers = Object.fromEntries(
          ids.map((id) => [id, { settings }]),
        );
        const documents = {
          ...layers,
          global: { ...layers.global, providers },
        };
        for (const [layer, document] of Object.entries(documents))
          write(files[layer as Layer](), JSON.stringify(document));
      };

      it("under Actualyze Desktop's policies, discovers only the launcher's own provider", async () => {
        arrange({});
        const { outcomes, targets } = await start({
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            policies: [deny("*"), allow("actualyze-start")],
            providers: {
              "actualyze-start": {
                settings: { ...settings, baseURL: OTHER, apiKey: "run-key" },
              },
            },
          }),
        });
        expect(targets).toEqual([
          {
            providerID: "actualyze-start",
            baseURL: OTHER,
            apiKey: "run-key",
            probe: ACTUALYZE_PROBE_ID,
          },
        ]);
        expect(outcomes).toEqual([
          { providerID: "actualyze", source: "skipped", reason: "unconfirmed" },
          { providerID: "actualyze-start", source: "discovered" },
        ]);
      });

      it("under Atlas's enabled_providers, sends the stored provider's key nowhere", async () => {
        arrange({});
        const { targets } = await start({
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            enabled_providers: ["actualyze-start"],
            provider: { "actualyze-start": { options: { baseURL: OTHER } } },
          }),
        });
        expect(targets).toEqual([]);
      });

      it.each<[string, Partial<Record<Layer, Record<string, unknown>>>]>([
        ["denies it by name", { global: { policies: [deny("actualyze")] } }],
        ["denies it by prefix", { project: { policies: [deny("act*")] } }],
        ["denies it by suffix", { project: { policies: [deny("*lyze")] } }],
        ["denies it with a ?", { project: { policies: [deny("act?alyze")] } }],
        [
          "denies it by a pattern whose last part is optional",
          { project: { policies: [deny("actualyze *")] } },
        ],
        [
          "allows it before denying everything",
          { project: { policies: [allow("actualyze"), deny("*")] } },
        ],
        [
          "denies everything and allows its name in another case",
          { project: { policies: [deny("*"), allow("Actualyze")] } },
        ],
        [
          "denies everything and allows a pattern for others",
          { project: { policies: [deny("*"), allow("actualyze-*")] } },
        ],
        ["disables every provider", { project: { disabled_providers: ["*"] } }],
        ["disables a prefix", { project: { disabled_providers: ["act*"] } }],
        [
          "disables a pattern with a ?",
          { project: { disabled_providers: ["act?alyze"] } },
        ],
        [
          "enables it and disables every provider",
          {
            project: {
              enabled_providers: ["actualyze"],
              disabled_providers: ["*"],
            },
          },
        ],
        [
          "denies its integration",
          { project: { policies: [deny("actualyze", "integration.use")] } },
        ],
        [
          "denies one account of its integration",
          { project: { policies: [deny("actualyze#o", "integration.use")] } },
        ],
        [
          "allows the provider but denies every integration",
          { project: { policies: [deny("*", "integration.use"), allow("*")] } },
        ],
        [
          "denies it in experimental.policies",
          { project: { experimental: { policies: [deny("actualyze")] } } },
        ],
        ["enables no provider", { project: { enabled_providers: [] } }],
        [
          "denies it beside malformed statements",
          {
            project: {
              policies: [
                deny("actualyze"),
                { action: "provider.use", resource: "*", effect: "ALLOW" },
                { action: "provider.use", effect: "allow" },
                null,
              ],
            },
          },
        ],
        [
          "in the system directory denies it, whatever the project allows",
          {
            system: { policies: [deny("actualyze")] },
            project: { policies: [allow("*")] },
          },
        ],
        [
          "in the project's overlay denies it by name",
          { overlay: { policies: [deny("actualyze")] } },
        ],
        [
          "in the project's overlay denies any pattern",
          { overlay: { policies: [deny("another-*")] } },
        ],
        [
          "in the project's overlay denies any integration",
          { overlay: { policies: [deny("another", "integration.use")] } },
        ],
        [
          "in the project's overlay disables every provider",
          { overlay: { disabled_providers: ["*"] } },
        ],
        [
          "in the project's overlay disables a prefix",
          { overlay: { disabled_providers: ["act*"] } },
        ],
        [
          "in the project's overlay disables a pattern with a ?",
          { overlay: { disabled_providers: ["act?alyze"] } },
        ],
      ])(
        "sends the key nowhere when a document %s",
        async (_name, documents) => {
          arrange(documents);
          const { outcomes, targets } = await start();
          expect(targets).toEqual([]);
          expect(outcomes).toEqual([
            {
              providerID: "actualyze",
              source: "skipped",
              reason: "unconfirmed",
            },
          ]);
        },
      );

      it.each<[string, Partial<Record<Layer, Record<string, unknown>>>]>([
        [
          "deny other providers",
          { project: { policies: [deny("another"), deny("actualyze-*")] } },
        ],
        [
          "deny everything for unrelated actions",
          {
            project: {
              policies: ["tool.use", "mcp.use", "integration.connect"].map(
                (action) => deny("*", action),
              ),
            },
          },
        ],
        [
          "use integration.use in its older form",
          {
            project: {
              policies: ["mcp:*", "skill:*", "plugin:*"].map((resource) =>
                deny(resource, "integration.use"),
              ),
            },
          },
        ],
        [
          "deny everything and then allow it",
          { project: { policies: [deny("*"), allow("actualyze")] } },
        ],
        [
          "deny everything and then allow a pattern that matches it",
          { project: { policies: [deny("*"), allow("act*")] } },
        ],
        [
          "allow it after disabled_providers disables everything",
          {
            project: {
              disabled_providers: ["*"],
              policies: [allow("actualyze")],
            },
          },
        ],
        [
          "are only disabled_providers patterns for others",
          { project: { disabled_providers: ["actualyze-*", "actualyze?"] } },
        ],
        [
          "deny it in experimental.policies and allow everything in policies",
          {
            project: {
              experimental: { policies: [deny("actualyze")] },
              policies: [allow("*")],
            },
          },
        ],
        ["enable it", { project: { enabled_providers: ["actualyze"] } }],
        [
          "are malformed",
          {
            global: { policies: deny("*") },
            project: {
              policies: [
                { action: "provider.use", resource: "*", effect: "DENY" },
                { action: "provider.use", effect: "deny" },
                { resource: "*", effect: "deny" },
                { action: "provider.use", resource: 1, effect: "deny" },
                [deny("*")],
                "deny",
              ],
            },
          },
        ],
        [
          "only allow in the project's overlay",
          { overlay: { policies: [allow("another")] } },
        ],
        [
          "in the project's overlay deny another provider by name",
          {
            overlay: {
              disabled_providers: ["other"],
              policies: [deny("another")],
            },
          },
        ],
      ])(
        "still discovers the entry when policies %s",
        async (_name, layers) => {
          arrange(layers);
          const { targets } = await start();
          expect(targets).toEqual([{ providerID: "actualyze", ...settings }]);
        },
      );

      it("reads a provider's V1 name in enabled_providers", () => {
        arrange(
          { project: { enabled_providers: ["azure-cognitive-services"] } },
          ["azure"],
        );
        expect(readConfiguredEntries(sources())[0]?.confirmed).toBe(true);
      });

      it("leaves out a provider disabled by name, even when a later policy allows it", async () => {
        arrange({
          project: {
            disabled_providers: ["actualyze"],
            policies: [allow("actualyze")],
          },
        });
        expect(await start()).toEqual({ outcomes: [], targets: [] });
      });

      it("reads plugin: and # in a provider ID literally", async () => {
        arrange(
          { project: { policies: [deny("plugin:corp"), deny("corp#eu")] } },
          ["plugin:corp", "corp#eu", "corp"],
        );
        const { targets } = await start();
        expect(targets.map((target) => target.providerID)).toEqual(["corp"]);
      });

      it("counts an integration.use deny of a provider ID that contains #", async () => {
        arrange(
          { project: { policies: [deny("corp#eu", "integration.use")] } },
          ["corp#eu"],
        );
        expect((await start()).targets).toEqual([]);
      });

      it.each([
        ["Corp #1", false],
        ["Corp #1#account", false],
        ["Corp #*", false],
        ["Corp #2", true],
        ["another#account", true],
      ])(
        "under an integration.use deny of %j, confirms the provider Corp #1: %s",
        async (resource, confirmed) => {
          arrange(
            { project: { policies: [deny(resource, "integration.use")] } },
            ["Corp #1"],
          );
          const { targets } = await start();
          expect(targets.map((target) => target.providerID)).toEqual(
            confirmed ? ["Corp #1"] : [],
          );
        },
      );

      it.each([
        ["with the other slash", "corp\\us", "corp/us", "linux"],
        ["in another case on Windows", "actualyze", "Actualyze", "win32"],
      ] as const)(
        "counts an overlay's deny that names the provider %s",
        (_name, id, resource, platform) => {
          arrange({ overlay: { policies: [deny(resource)] } }, [id]);
          const [entry] = readConfiguredEntries({
            ...sources(),
            platform,
            app: { name: "cli", version: "2.5.1" },
          });
          expect(entry?.confirmed).toBe(false);
        },
      );

      it("matches provider.use patterns as OpenCode's Wildcard does, a deny in any case", async () => {
        const characters = [..."abA*? /\\:#.+$^()[]{}|-\n"];
        const piece = fc.constantFrom(...characters);
        // Deriving the pattern from the ID makes a match likely.
        const cases = fc
          .array(
            fc.tuple(
              fc.constantFrom(...characters.filter((ch) => !"*?".includes(ch))),
              fc.oneof(
                { weight: 6, arbitrary: fc.constant("keep") },
                fc.constantFrom("*", "?", ""),
                fc.constant("upper"),
                piece,
              ),
            ),
            { minLength: 1, maxLength: 5 },
          )
          .chain((pairs) =>
            fc.record({
              id: fc.constant(pairs.map(([ch]) => ch).join("")),
              pattern: fc
                .constantFrom("", "", " *", "*")
                .map(
                  (end) =>
                    pairs
                      .map(([ch, change]) =>
                        change === "keep"
                          ? ch
                          : change === "upper"
                            ? ch.toUpperCase()
                            : change,
                      )
                      .join("") + end,
                ),
            }),
          );
        const confirmedUnder = (id: string, policies: unknown[]) =>
          readConfiguredEntries(
            sources({
              OPENCODE_CONFIG_CONTENT: JSON.stringify({
                providers: { [id]: { settings } },
                policies,
              }),
            }),
          )[0]?.confirmed;
        const runs = 500;
        let matched = 0;
        await fc.assert(
          fc.property(cases, ({ id, pattern }) => {
            const denies = matchWildcard(id, pattern, true);
            if (denies) matched += 1;
            expect(confirmedUnder(id, [deny(pattern)])).toBe(!denies);
            expect(confirmedUnder(id, [deny("*"), allow(pattern)])).toBe(
              matchWildcard(id, pattern, false),
            );
          }),
          { numRuns: runs },
        );
        expect(matched).toBeGreaterThan(runs / 5);
        expect(matched).toBeLessThan((runs * 4) / 5);
      });

      it("confirms no entry OpenCode's own policy decision denies", async () => {
        const ids = [
          "actualyze",
          "actualyze-start",
          "azure",
          "plugin:corp",
          "corp#eu",
          "corp\\us",
          "Corp #1",
        ];
        const patterns = fc.constantFrom(
          ...ids,
          "*",
          "actualyze*",
          "actualyze-*",
          "actualyze *",
          "actualyze?start",
          "*start",
          "a*e",
          "Actualyze",
          "AZURE",
          "azure-cognitive-services",
          "mcp:*",
          "plugin:*",
          "plugin:actualyze",
          "corp#*",
          "corp?eu",
          "corp/us",
          "corp\\*",
          "Corp #*",
          "Corp #1#account",
          "Corp #1 *",
          "Corp #2",
          "actualyze#account",
          "*#account",
          "another",
        );
        const statement = fc.record({
          action: fc.constantFrom(
            "provider.use",
            "provider.use",
            "integration.use",
            "mcp.use",
          ),
          resource: patterns,
          effect: fc.oneof(
            { weight: 9, arbitrary: fc.constantFrom("allow", "deny") },
            fc.constantFrom("DENY", null),
          ),
        });
        /** Mostly absent, so that many entries stay undenied. */
        const rarely = <T>(value: fc.Arbitrary<T>) =>
          fc.oneof({ weight: 5, arbitrary: fc.constant(undefined) }, value);
        const statements = fc.array(statement, { maxLength: 3 });
        const names = fc.array(patterns, { maxLength: 3 });
        const document = fc
          .record({
            enabled_providers: rarely(names),
            disabled_providers: rarely(names),
            experimental: rarely(fc.record({ policies: statements })),
            policies: fc.oneof(fc.constant([]), statements),
          })
          .map((value) => JSON.parse(JSON.stringify(value)) as typeof value);
        const runs = 500;
        let denied = 0;
        let confirmed = 0;
        const layers = fc.record({
          global: document,
          project: document,
          overlay: rarely(document).map((value) => value ?? {}),
          system: document,
        });
        await fc.assert(
          fc.property(layers, (documents) => {
            arrange(documents, ids);
            const entries = readConfiguredEntries(sources());
            // OpenCode evaluates the last-loaded document first, and loads the
            // system directory's policies before every other document's.
            const { global: base, project: own, overlay, system } = documents;
            const policies = [overlay, own, base, system].flatMap((each) => {
              const result = normalize(each);
              return result.type === "normalized"
                ? ((result.encoded.policies ?? []) as Policies)
                : [];
            });
            for (const id of ids) {
              const accepted = entries.some(
                (entry) => entry.providerID === id && entry.confirmed,
              );
              if (accepted) confirmed += 1;
              const decisions = [
                decision(policies, "provider.use", id),
                decision(policies, "integration.use", id),
                decision(
                  policies,
                  "integration.use",
                  integrationResource(id, "account"),
                ),
              ];
              if (!decisions.includes("deny")) continue;
              denied += 1;
              expect(accepted, id).toBe(false);
            }
          }),
          { numRuns: runs },
        );
        expect(denied).toBeGreaterThan(runs / 5);
        expect(confirmed).toBeGreaterThan(runs / 5);
        // It writes thousands of files, which a busy disk can slow down.
      }, 60_000);
    });

    it("sends the global file's authorization header with the key when the project entry sets only another header", async () => {
      write(
        global(),
        providerJSON(
          "actualyze",
          { baseURL: BASE, apiKey: "global-key", probe: ACTUALYZE_PROBE_ID },
          { headers: { Authorization: "Bearer gateway", "X-Team": "a" } },
        ),
      );
      write(
        project(),
        providerJSON("actualyze", {}, { headers: { "x-team": "b" } }),
      );
      const { outcomes, targets } = await start();
      expect(outcomes).toEqual([
        { providerID: "actualyze", source: "discovered" },
      ]);
      expect(targets).toEqual([
        {
          providerID: "actualyze",
          baseURL: BASE,
          apiKey: "global-key",
          probe: ACTUALYZE_PROBE_ID,
          headers: { Authorization: "Bearer gateway", "x-team": "b" },
        },
      ]);
    });

    it("still discovers another provider's valid entry at its own address with its own key", async () => {
      write(
        global(),
        providerJSON(
          "actualyze",
          { baseURL: BASE, apiKey: "own-key", probe: ACTUALYZE_PROBE_ID },
          {
            discovery: { format: "openai", path: "/v1/models" },
            models: {
              voice: { type: "realtime", realtime: { protocol: "openai" } },
            },
          },
        ),
      );
      write(
        project(),
        providerJSON(
          "actualyze-stage",
          { baseURL: OTHER, apiKey: "stage-key", probe: ACTUALYZE_PROBE_ID },
          { discovery: { format: "unknown" } },
        ),
      );
      const { outcomes, targets } = await start();
      expect(targets).toEqual([
        {
          providerID: "actualyze",
          baseURL: BASE,
          apiKey: "own-key",
          probe: ACTUALYZE_PROBE_ID,
        },
      ]);
      expect(outcomes).toEqual([
        { providerID: "actualyze", source: "discovered" },
        {
          providerID: "actualyze-stage",
          source: "skipped",
          reason: "unconfirmed",
        },
      ]);
    });
  });

  it("sends no request on Windows with OpenCode 2.6.0, where Group Policy could replace the base URL", async () => {
    write(path.join(cwd, "opencode.json"), actualyzeAt(BASE));
    const discover = vi.fn();
    const outcomes = await startupDiscovery({
      entries: readConfiguredEntries({
        ...sources(),
        platform: "win32",
        app: { name: "cli", version: "2.6.0" },
      }),
      store: createStore(),
      state: createTransformState(),
      timeoutMs: 5000,
      discover,
    });
    expect(outcomes).toEqual([
      { providerID: "actualyze", source: "skipped", reason: "unconfirmed" },
    ]);
    expect(discover).not.toHaveBeenCalled();
  });

  it("sends no request to a base URL that only a {file:} inside an environment value names", async () => {
    write(path.join(cwd, "opencode.json"), actualyzeAt(BASE));
    write(path.join(root, "url.txt"), "http://127.0.0.1:9/from-file/v1");
    // OpenCode leaves this token literal, so the effective base URL is not
    // an http(s) URL and there is nothing to discover.
    write(
      path.join(cwd, ".opencode", "opencode.json"),
      providerJSON("actualyze", { baseURL: "{env:SCOUT_URL}" }),
    );
    const discover = vi.fn();
    const outcomes = await startupDiscovery({
      entries: readConfiguredEntries(
        sources({ SCOUT_URL: `{file:${path.join(root, "url.txt")}}` }),
      ),
      store: createStore(),
      state: createTransformState(),
      timeoutMs: 5000,
      discover,
    });
    expect(outcomes).toEqual([]);
    expect(discover).not.toHaveBeenCalled();
  });

  it("sends no request while a managed preference plist exists, and still serves the stored binding", async () => {
    write(path.join(cwd, "opencode.json"), actualyzeAt(BASE));
    write(plist, "<plist/>");
    const entries = readConfiguredEntries(sources());
    const [first] = entries;
    expect(first?.confirmed).toBe(false);
    const discover = vi.fn();
    const cold = await startupDiscovery({
      entries,
      store: createStore(),
      state: createTransformState(),
      timeoutMs: 5000,
      discover,
    });
    expect(cold).toEqual([
      { providerID: "actualyze", source: "skipped", reason: "unconfirmed" },
    ]);

    const store = createStore();
    const state = createTransformState();
    const keys = targetKeys({
      providerID: "actualyze",
      baseURL: normalizeBaseURL(BASE),
      probe: ACTUALYZE_PROBE_ID,
      apiKey: "k",
      headers: undefined,
    });
    const stored: Binding = {
      key: keys.key,
      endpointKey: keys.endpointKey,
      providerID: "actualyze",
      credential: "settings",
      inventory: {
        modelListAttempt: "ready",
        probeAttempt: "complete",
        models: [{ id: "gpt-4o" }],
        completedAt: "2026-11-10T00:00:00.000Z",
      },
    };
    store.seed(stored);
    const warm = await startupDiscovery({
      entries,
      store,
      state,
      timeoutMs: 5000,
      discover,
    });
    expect(warm).toEqual([{ providerID: "actualyze", source: "stored" }]);
    expect(state.active.get("actualyze")).toBe(stored);
    expect(discover).not.toHaveBeenCalled();
  });
});

describe("startupDiscovery", () => {
  const entry: ConfiguredEntry = {
    providerID: "actualyze",
    baseURL: BASE,
    apiKey: "k1",
    probe: ACTUALYZE_PROBE_ID,
    confirmed: true,
  };
  const keysOf = (e: ConfiguredEntry) =>
    targetKeys({
      providerID: e.providerID,
      baseURL: normalizeBaseURL(e.baseURL),
      probe: e.probe,
      apiKey: e.apiKey,
      headers: e.headers,
    });
  const inventory = (ids: string[]) => ({
    modelListAttempt: "ready" as const,
    probeAttempt: "complete" as const,
    models: ids.map((id) => ({ id })),
    completedAt: "2026-11-10T00:00:00.000Z",
  });
  const ok =
    (ids: string[]) =>
    async (
      _target: DiscoveryTarget,
      _signal: AbortSignal,
    ): Promise<DiscoveryResult> => ({ ok: true, inventory: inventory(ids) });
  /** An inventory for the entry's endpoint and key, filed under `credential`. */
  const storedUnder = (
    e: ConfiguredEntry,
    credential: Binding["credential"],
    completedAt = "2026-11-10T00:00:00.000Z",
  ): Binding => ({
    ...credentialKeys(keysOf(e), credential),
    providerID: e.providerID,
    credential,
    inventory: { ...inventory(["gpt-4o"]), completedAt },
  });

  it("serves a stored binding for the entry's endpoint and key without any request", async () => {
    const store = createStore();
    const state = createTransformState();
    const keys = keysOf(entry);
    const stored: Binding = {
      key: keys.key,
      endpointKey: keys.endpointKey,
      providerID: "actualyze",
      credential: "settings",
      inventory: inventory(["gpt-4o"]),
    };
    store.seed(stored);
    const discover = vi.fn(ok([]));
    const outcomes = await startupDiscovery({
      entries: [entry],
      store,
      state,
      timeoutMs: 5000,
      discover,
    });
    expect(outcomes).toEqual([{ providerID: "actualyze", source: "stored" }]);
    expect(state.active.get("actualyze")).toBe(stored);
    expect(discover).not.toHaveBeenCalled();
  });

  it("serves an inventory stored under the integration's environment credential when the key is the environment key, confirmed or not, without any request", async () => {
    const store = createStore();
    const stored = storedUnder(entry, environmentCredential("k1"));
    store.seed(stored);
    expect(store.served(stored.key)).toBeUndefined();
    const discover = vi.fn(ok([]));
    // Locations of one process share the store, so the first start finds the
    // binding unverified and the second finds it already verified.
    for (const confirmed of [false, true]) {
      const state = createTransformState();
      const outcomes = await startupDiscovery({
        entries: [{ ...entry, confirmed }],
        store,
        state,
        timeoutMs: 5000,
        integrationEnvKey: "k1",
        discover,
      });
      expect(outcomes).toEqual([{ providerID: "actualyze", source: "stored" }]);
      expect(state.active.get("actualyze")).toBe(stored);
    }
    expect(discover).not.toHaveBeenCalled();
  });

  const EARLIER = "2026-11-10T00:00:00.000Z";
  const LATER = "2026-11-11T00:00:00.000Z";
  it.each([
    ["the environment one is newer", EARLIER, LATER, "environment"],
    ["the settings one is newer", LATER, EARLIER, "settings"],
    ["both completed at the same time", EARLIER, EARLIER, "settings"],
  ] as const)(
    "with an inventory stored under both credentials, when %s (settings %s, environment %s), serves the %s one",
    async (_name, settingsAt, environmentAt, served) => {
      const store = createStore();
      const state = createTransformState();
      const stored = {
        settings: storedUnder(entry, "settings", settingsAt),
        environment: storedUnder(
          entry,
          environmentCredential("k1"),
          environmentAt,
        ),
      };
      store.seed(stored.settings);
      store.seed(stored.environment);
      const discover = vi.fn(ok([]));
      const outcomes = await startupDiscovery({
        entries: [entry],
        store,
        state,
        timeoutMs: 5000,
        integrationEnvKey: "k1",
        discover,
      });
      expect(outcomes).toEqual([{ providerID: "actualyze", source: "stored" }]);
      expect(state.active.get("actualyze")).toBe(stored[served]);
      expect(discover).not.toHaveBeenCalled();
    },
  );

  it("does not serve a record found under the environment store key whose own credential is another one", async () => {
    const store = createStore();
    const state = createTransformState();
    const mismatched: Binding = {
      ...storedUnder(entry, environmentCredential("k1")),
      credential: "settings",
    };
    store.seed(mismatched);
    // The store serves a record marked `settings` without verification.
    expect(store.served(mismatched.key)).toBe(mismatched);
    const discover = vi.fn(ok([]));
    const outcomes = await startupDiscovery({
      entries: [{ ...entry, confirmed: false }],
      store,
      state,
      timeoutMs: 5000,
      integrationEnvKey: "k1",
      discover,
    });
    expect(outcomes).toEqual([
      { providerID: "actualyze", source: "skipped", reason: "unconfirmed" },
    ]);
    expect(state.active.size).toBe(0);
    expect(discover).not.toHaveBeenCalled();
  });

  it.each([
    ["the environment key is unset", "actualyze", undefined],
    ["the environment key is not the entry's key", "actualyze", "other"],
    ["the provider is not actualyze", "actualyze-stage", "k1"],
  ])(
    "skips an unconfirmed entry with an inventory stored under an environment credential when %s",
    async (_name, providerID, integrationEnvKey) => {
      const store = createStore();
      const state = createTransformState();
      const unconfirmed = { ...entry, providerID, confirmed: false };
      // A session files an inventory under the key the environment held at
      // the time, so the store can hold one for each of them.
      for (const key of ["k1", "other"])
        store.seed(storedUnder(unconfirmed, environmentCredential(key)));
      const discover = vi.fn(ok([]));
      const outcomes = await startupDiscovery({
        entries: [unconfirmed],
        store,
        state,
        timeoutMs: 5000,
        integrationEnvKey,
        discover,
      });
      expect(outcomes).toEqual([
        { providerID, source: "skipped", reason: "unconfirmed" },
      ]);
      expect(state.active.size).toBe(0);
      expect(discover).not.toHaveBeenCalled();
    },
  );

  it("discovers with the entry's own base URL and key, seeds the store, serves and persists the binding", async () => {
    const store = createStore();
    const state = createTransformState();
    const persist = vi.fn(async () => {});
    const discover = vi.fn(ok(["gpt-4o", "gpt-4o-mini"]));
    const outcomes = await startupDiscovery({
      entries: [entry],
      store,
      state,
      timeoutMs: 5000,
      discover,
      persist,
    });
    expect(outcomes).toEqual([
      { providerID: "actualyze", source: "discovered" },
    ]);
    expect(discover).toHaveBeenCalledTimes(1);
    expect(discover.mock.calls[0]?.[0]).toEqual({
      providerID: "actualyze",
      baseURL: BASE,
      apiKey: "k1",
      probe: ACTUALYZE_PROBE_ID,
    });
    const keys = keysOf(entry);
    const served = store.served(keys.key);
    expect(served).toMatchObject({
      key: keys.key,
      endpointKey: keys.endpointKey,
      providerID: "actualyze",
      credential: "settings",
    });
    expect(state.active.get("actualyze")).toBe(served);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith(served);
  });

  it("also seeds the binding under the integration's environment credential when the key is the environment key, so the first sync keeps it", async () => {
    const store = createStore();
    const state = createTransformState();
    const persist = vi.fn(async () => {});
    await startupDiscovery({
      entries: [entry],
      store,
      state,
      timeoutMs: 5000,
      integrationEnvKey: "k1",
      discover: vi.fn(ok(["gpt-4o"])),
      persist,
    });
    const keys = keysOf(entry);
    const credential = environmentCredential("k1");
    expect(credential).toMatch(/^integration:[0-9a-f]{64}$/);
    const integrationKey = credentialKeys(keys, credential).key;
    expect(store.served(integrationKey)).toBeUndefined();
    expect(store.verify(integrationKey, credential)).toBe(true);
    expect(store.served(integrationKey)).toMatchObject({
      key: integrationKey,
      endpointKey: keys.endpointKey,
      credential,
    });
    expect(state.active.get("actualyze")?.credential).toBe("settings");
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it("does not seed the integration credential when the environment key differs from the entry's key", async () => {
    const store = createStore();
    const state = createTransformState();
    await startupDiscovery({
      entries: [entry],
      store,
      state,
      timeoutMs: 5000,
      integrationEnvKey: "other",
      discover: vi.fn(ok(["gpt-4o"])),
    });
    const integrationKey = credentialKeys(
      keysOf(entry),
      environmentCredential("other"),
    ).key;
    expect(store.verify(integrationKey, environmentCredential("other"))).toBe(
      false,
    );
  });

  it("changes nothing on a failed or thrown discovery, and skips the request when the budget is 0", async () => {
    const store = createStore();
    const state = createTransformState();
    const failing = vi.fn(async (): Promise<DiscoveryResult> => ({
      ok: false,
      failure: "unreachable",
      modelListAttempt: "unreachable",
    }));
    expect(
      await startupDiscovery({
        entries: [entry],
        store,
        state,
        timeoutMs: 5000,
        discover: failing,
      }),
    ).toEqual([
      { providerID: "actualyze", source: "failed", reason: "unreachable" },
    ]);
    const throwing = vi.fn(async (): Promise<DiscoveryResult> => {
      throw new Error("boom");
    });
    expect(
      await startupDiscovery({
        entries: [entry],
        store: createStore(),
        state,
        timeoutMs: 5000,
        discover: throwing,
      }),
    ).toEqual([{ providerID: "actualyze", source: "failed", reason: "error" }]);
    const skipped = vi.fn();
    expect(
      await startupDiscovery({
        entries: [entry],
        store,
        state,
        timeoutMs: 0,
        discover: skipped,
      }),
    ).toEqual([
      { providerID: "actualyze", source: "skipped", reason: "budget" },
    ]);
    expect(skipped).not.toHaveBeenCalled();
    expect(state.active.size).toBe(0);
    expect(store.served(keysOf(entry).key)).toBeUndefined();
  });

  it("goes through the store's job path: a failed start is recorded and an immediate second start is throttled without a request", async () => {
    const store = createStore();
    const state = createTransformState();
    const failing = vi.fn(async (): Promise<DiscoveryResult> => ({
      ok: false,
      failure: "unreachable",
      modelListAttempt: "unreachable",
    }));
    await startupDiscovery({
      entries: [entry],
      store,
      state,
      timeoutMs: 5000,
      discover: failing,
    });
    expect(store.state(keysOf(entry).key)?.failure?.kind).toBe("unreachable");
    const again = vi.fn(ok(["gpt-4o"]));
    expect(
      await startupDiscovery({
        entries: [entry],
        store,
        state,
        timeoutMs: 5000,
        discover: again,
      }),
    ).toEqual([
      { providerID: "actualyze", source: "failed", reason: "throttled" },
    ]);
    expect(again).not.toHaveBeenCalled();
  });

  it("does not seed the integration credential for a provider other than actualyze", async () => {
    const store = createStore();
    const state = createTransformState();
    const stage: ConfiguredEntry = { ...entry, providerID: "actualyze-stage" };
    const persist = vi.fn(async () => {});
    await startupDiscovery({
      entries: [stage],
      store,
      state,
      timeoutMs: 5000,
      integrationEnvKey: "k1",
      discover: vi.fn(ok(["gpt-4o"])),
      persist,
    });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(state.active.get("actualyze-stage")?.credential).toBe("settings");
  });

  it("runs the entries concurrently, each with its own abort signal, so the wait is one budget", async () => {
    const store = createStore();
    const state = createTransformState();
    const started: string[] = [];
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const discover = vi.fn(
      async (
        target: DiscoveryTarget,
        signal: AbortSignal,
      ): Promise<DiscoveryResult> => {
        expect(signal).toBeInstanceOf(AbortSignal);
        started.push(target.providerID);
        await gate;
        return { ok: true, inventory: inventory([`m-${target.providerID}`]) };
      },
    );
    const second: ConfiguredEntry = {
      ...entry,
      providerID: "actualyze-stage",
    };
    const pending = startupDiscovery({
      entries: [entry, second],
      store,
      state,
      timeoutMs: 1234,
      discover,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual(["actualyze", "actualyze-stage"]);
    release?.();
    const outcomes = await pending;
    expect(outcomes.map((o) => o.source)).toEqual(["discovered", "discovered"]);
    expect(state.active.size).toBe(2);
  });
});

describe("readOptions startupTimeoutMs", () => {
  it("defaults to 5000, clamps to 1000 through 60000, and 0 or less disables", () => {
    expect(readOptions(undefined).startupTimeoutMs).toBe(5000);
    expect(readOptions({ startupTimeoutMs: 10 }).startupTimeoutMs).toBe(1000);
    expect(readOptions({ startupTimeoutMs: 99_999 }).startupTimeoutMs).toBe(
      60_000,
    );
    expect(readOptions({ startupTimeoutMs: 0 }).startupTimeoutMs).toBe(0);
    expect(readOptions({ startupTimeoutMs: -5 }).startupTimeoutMs).toBe(0);
    expect(readOptions({ startupTimeoutMs: "x" }).startupTimeoutMs).toBe(5000);
  });

  it("names the integration's environment variable the double seed keys on", () => {
    expect(ACTUALYZE_ENV).toBe("ACTUALYZE_API_KEY");
  });
});
