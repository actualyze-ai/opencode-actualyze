/**
 * Startup discovery (#20): the models of an Actualyze provider entry that
 * the plugin can read from OpenCode's own configuration sources are in the
 * catalog before the first session of a start resolves its model, so a
 * one-shot `opencode run -m <id>/<model>` and `opencode models` work as the
 * first command of a start.
 *
 * OpenCode resolves a session's model at once from the catalog as it stands
 * and gives a plugin no hook before that, while the refresher starts no
 * discovery before the host's activation has ended (see `refresher.ts`).
 * So `setup` does two things here, both bounded and both without the host:
 * it serves a stored inventory for such an entry at once, and, when there
 * is none, discovers the entry with its own base URL and its own key. The
 * key never goes anywhere but the base URL the entry names, which keeps
 * the rule the activation gate exists for.
 *
 * Only an entry that names the Actualyze probe, an http(s) `baseURL` and
 * an `apiKey` the plugin can resolve is read. The built-in `actualyze`
 * provider (a connected integration key, no config entry) is not: its key
 * is known only to the host, so its first start keeps the refresher's path.
 *
 * The sources, their order and the substitutions mirror OpenCode 2.4.5 and
 * 2.4.6 (`packages/core/src/config.ts` `load`, `config/discovery.ts`,
 * `config/variable.ts` and `config/normalize.ts`). `readConfiguration`
 * lists them. `{env:NAME}` and `{file:path}` are replaced in the raw text
 * of each document before it is parsed. A file path is relative to that
 * document's directory. A missing value becomes the empty string.
 * Comments and trailing commas are accepted as OpenCode accepts them.
 * Startup discovery runs on OpenCode 2.4.5 and every later release and
 * assumes later releases load configuration as 2.4.6 does (see
 * `FOLD_VERSIONS`). On Windows it stops at 2.6.0, which can read Group
 * Policy (see `readsGroupPolicy`).
 *
 * An entry is discovered unless a source the plugin cannot fold could set
 * its base URL, key or probe. Such an entry is still served from storage,
 * which sends nothing.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandBaseURL } from "./base-url";
import { isPlainRecord } from "./catalog-evidence";
import {
  ACTUALYZE_ENV,
  ACTUALYZE_INTEGRATION_ID,
  ACTUALYZE_PROBE_ID,
  NEVER_PROBED_PROVIDER_IDS,
} from "./constants";
import {
  discoverProvider,
  normalizeBaseURL,
  type DiscoveryResult,
  type DiscoveryTarget,
} from "./discover";
import {
  credentialKeys,
  fingerprint,
  targetKeys,
  type Binding,
  type DiscoveryStore,
} from "./store";
import type { TransformState } from "./transform";

/** One provider entry read from the configuration, with its key resolved. */
export interface ConfiguredEntry {
  readonly providerID: string;
  readonly baseURL: string;
  readonly apiKey: string;
  readonly probe: string;
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * The base URL, key and probe are the ones OpenCode's effective
   * configuration will have under the configuration rules of 2.4.5 and
   * 2.4.6, which later releases are assumed to follow. An entry is
   * confirmed unless a source the plugin cannot fold could set its base
   * URL, key or probe. Only a confirmed entry is discovered.
   */
  readonly confirmed: boolean;
}

export interface ConfigSources {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The project directory (`location.directory`). */
  readonly cwd: string;
  /** The user's home directory, for the global configuration. */
  readonly home?: string;
  /** Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** The managed system directory; defaults to the platform's. */
  readonly systemDirectory?: string;
  /** The macOS managed preference plists; default to the platform's. */
  readonly preferences?: readonly string[];
  /** The host's `context.app`, read as untrusted input. */
  readonly app?: unknown;
  /** The location's project ID (`context.location.project.id`), read as untrusted input. */
  readonly projectID?: unknown;
}

/**
 * The OpenCode releases startup discovery runs on. `min` is 2.4.5, the
 * oldest release whose configuration loading `readConfiguration` was
 * checked against. 2.4.5 and 2.4.6 load configuration the same way
 * (`Config.load`, `ConfigDiscovery.discover`, `ConfigVariable.substitute`,
 * `ConfigNormalize` and the provider config schema). 2.4.4 differs. It
 * reads no project source when the project directory is the global or
 * system directory.
 *
 * There is no upper bound. Startup assumes every later release loads
 * configuration as 2.4.6 does, apart from Windows Group Policy (see
 * `readsGroupPolicy`). If a later release changes that, startup can send
 * the key to a base URL that release no longer uses, until the plugin is
 * updated. Nothing watches for such a change.
 */
export const FOLD_VERSIONS = { min: [2, 4, 5] } as const;

/**
 * The first OpenCode release that reads managed configuration from Windows
 * Group Policy (`ConfigDiscovery.registryKey`,
 * `HKLM\SOFTWARE\Policies\opencode`).
 */
const GROUP_POLICY_VERSION = [2, 6, 0] as const;

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 3; i += 1) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * A semantic version: `major.minor.patch`, an optional pre-release suffix
 * of dot-separated identifiers (numeric ones without leading zeros) and
 * optional build metadata, which takes no part in precedence.
 */
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

interface ParsedVersion {
  /** `major`, `minor` and `patch`. */
  readonly core: readonly number[];
  readonly prerelease: boolean;
}

/** `version` parsed, or `undefined` when it is not a semantic version. */
function parseVersion(version: string): ParsedVersion | undefined {
  const match = SEMVER.exec(version);
  if (!match) return undefined;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] !== undefined,
  };
}

/**
 * Whether `version` is at or above `FOLD_VERSIONS.min` by semantic version
 * precedence. A pre-release ranks below its release, so `2.4.5-rc.1` is
 * below the minimum and `2.4.7-beta.1` is above it. A version that is not a
 * semantic version, such as `unknown` or `local`, is not.
 */
export function atLeastFoldMinimum(version: string): boolean {
  const parsed = parseVersion(version);
  if (!parsed) return false;
  const order = compareVersions(parsed.core, FOLD_VERSIONS.min);
  return order > 0 || (order === 0 && !parsed.prerelease);
}

/**
 * Whether the host may read managed configuration from Windows Group
 * Policy. OpenCode 2.6.0 and later do on Windows and rank it above every
 * other source, so it can replace a base URL startup read elsewhere.
 * Startup does not read the registry and cannot tell whether a policy is
 * set. A pre-release of 2.6.0 may already read it, so it counts too, and so
 * does a version that cannot be compared.
 */
export function readsGroupPolicy(
  platform: NodeJS.Platform,
  app: unknown,
): boolean {
  if (platform !== "win32") return false;
  const version =
    typeof app === "object" && app !== null
      ? (app as { version?: unknown }).version
      : undefined;
  const parsed =
    typeof version === "string" ? parseVersion(version) : undefined;
  return !parsed || compareVersions(parsed.core, GROUP_POLICY_VERSION) >= 0;
}

/**
 * The `app.name` OpenCode's CLI server gives itself in a process with this
 * environment (`packages/cli/src/server-process.ts`). It is
 * `OPENCODE_CLIENT` when that is set, even to the empty string. Otherwise it
 * is the build's `OPENCODE_ARTIFACT`, which is `cli` for the compiled
 * binary and `cli-node` for the Node build.
 */
function cliAppNames(env: ConfigSources["env"]): readonly string[] {
  const client = env["OPENCODE_CLIENT"];
  return client !== undefined ? [client] : ["cli", "cli-node"];
}

/**
 * Whether the host's configuration fold is likely the one startup
 * reproduces. That needs an `app.version` at or above `FOLD_VERSIONS.min`
 * (`atLeastFoldMinimum`). It also needs the
 * `app.name` the CLI server derives from this process's environment,
 * because only the CLI server takes its configuration options from that
 * environment. An SDK-embedded host takes them from its embedder, where the
 * plugin cannot see them. It keeps the name its embedder chose, `sdk` by
 * default, which is never accepted.
 *
 * The name match is a heuristic, not proof. A host that reports the CLI's
 * derived name and a version at or above the minimum is accepted.
 */
export function hostFoldMatches(
  app: unknown,
  env: ConfigSources["env"],
): boolean {
  if (typeof app !== "object" || app === null) return false;
  const { name, version } = app as { name?: unknown; version?: unknown };
  if (typeof name !== "string" || name === "sdk") return false;
  if (!cliAppNames(env).includes(name)) return false;
  return typeof version === "string" && atLeastFoldMinimum(version);
}

const FILE_NAMES = ["opencode.json", "opencode.jsonc"] as const;

/** OpenCode's system configuration directory (`ConfigDiscovery.systemDirectory`). */
export function systemDirectory(
  platform: NodeJS.Platform,
  env: ConfigSources["env"],
): string {
  if (platform === "darwin") return "/Library/Application Support/opencode";
  if (platform === "win32")
    return path.join(env["ProgramData"] || "C:\\ProgramData", "opencode");
  return "/etc/opencode";
}

/**
 * OpenCode's macOS MDM managed preference plists, most specific first
 * (`ConfigDiscovery.preferencePaths`). The first present one is loaded.
 */
export function preferencePaths(user: string): string[] {
  return [
    path.join(
      "/Library/Managed Preferences",
      user,
      "ai.opencode.managed.plist",
    ),
    "/Library/Managed Preferences/ai.opencode.managed.plist",
  ];
}

function currentUser(): string {
  try {
    return os.userInfo().username;
  } catch {
    return "user";
  }
}

/** OpenCode's CLI reads a boolean environment flag as `1` or `true`. */
function truthy(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true";
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * What a path is. It is `unknown` when it cannot be checked (a permission
 * or I/O error). The source may then exist, so startup cannot establish
 * what it holds.
 */
export type PathKind = "file" | "directory" | "other" | "missing" | "unknown";

export function pathKind(input: string): PathKind {
  try {
    const stats = statSync(input);
    if (stats.isFile()) return "file";
    return stats.isDirectory() ? "directory" : "other";
  } catch (error) {
    return isMissing(error) ? "missing" : "unknown";
  }
}

/**
 * `realpath`, or the absolute path when the path is missing or access is
 * denied, as OpenCode's `FSUtil.resolve` falls back. `undefined` for any
 * other failure, which OpenCode does not recover from either.
 */
function resolvePath(input: string): string | undefined {
  const absolute = path.resolve(input);
  try {
    return realpathSync(absolute);
  } catch (error) {
    const code = errorCode(error);
    return isMissing(error) || code === "EACCES" || code === "EPERM"
      ? absolute
      : undefined;
  }
}

/**
 * The result of `parseJsonc`. A failure is `definite` when `jsonc-parser`
 * also reports an error for the text, so OpenCode rejects it too.
 */
export type JsoncResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly definite: boolean };

const MAX_DEPTH = 256;

/**
 * Characters `jsonc-parser` may treat differently from `parseJsonc`
 * (Unicode whitespace, line and paragraph separators, the byte order mark,
 * vertical tab and form feed). A grammar failure in text that holds one is
 * not definite.
 */
const DOUBTFUL_CHARACTERS =
  // Vertical tab and form feed are among them.
  // eslint-disable-next-line no-control-regex
  /[\u000b\u000c\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/u;

class JsoncFailure extends Error {
  constructor(readonly definite: boolean) {
    super("invalid configuration text");
  }
}

/**
 * Parse configuration text at least as strictly as OpenCode, which uses
 * `jsonc-parser` with `allowTrailingComma` and rejects a document with any
 * parse error. JSON with `//` and terminated `/* *\/` comments and a
 * trailing comma after the last member or element is accepted and gives
 * the value `jsonc-parser` gives. Everything else fails. That includes
 * input `jsonc-parser` might accept with another value or recover from,
 * such as an unterminated comment, whitespace other than space, tab, line
 * feed and carriage return (a byte order mark among them), U+2028 and
 * U+2029 anywhere (`jsonc-parser` ends a line comment at them), a
 * `__proto__` key (which `jsonc-parser` assigns as the prototype), a number
 * that overflows to an infinite value (which `jsonc-parser` returns and
 * OpenCode's schema then rejects) and nesting deeper than 256.
 *
 * Each grammar failure of the plain JSON-with-comments syntax is one
 * `jsonc-parser` reports as well, unless the text holds a doubtful
 * character, so it is `definite`. The other failures are not.
 */
export function parseJsonc(text: string): JsoncResult {
  let i = 0;
  const grammarIsDefinite = text.length > 0 && !DOUBTFUL_CHARACTERS.test(text);
  const fail = (): never => {
    throw new JsoncFailure(grammarIsDefinite);
  };
  const failIndefinitely = (): never => {
    throw new JsoncFailure(false);
  };
  const skip = (): void => {
    for (;;) {
      const ch = text[i];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        i += 1;
        continue;
      }
      if (ch === "/" && text[i + 1] === "/") {
        i += 2;
        while (i < text.length && text[i] !== "\n" && text[i] !== "\r") {
          if (text[i] === "\u2028" || text[i] === "\u2029") fail();
          i += 1;
        }
        continue;
      }
      if (ch === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        if (end === -1) fail();
        const body = text.slice(i + 2, end);
        if (body.includes("\u2028") || body.includes("\u2029")) fail();
        i = end + 2;
        continue;
      }
      return;
    }
  };
  const stringToken =
    // JSON forbids raw control characters inside a string.
    // eslint-disable-next-line no-control-regex
    /"(?:[^"\\\u0000-\u001f\u2028\u2029]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const numberToken = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const readString = (): string => {
    stringToken.lastIndex = i;
    const match = stringToken.exec(text);
    if (!match) return fail();
    i = stringToken.lastIndex;
    return JSON.parse(match[0]) as string;
  };
  const readValue = (depth: number): unknown => {
    if (depth > MAX_DEPTH) failIndefinitely();
    skip();
    const ch = text[i];
    if (ch === "{") {
      i += 1;
      const result: Record<string, unknown> = {};
      skip();
      if (text[i] === "}") {
        i += 1;
        return result;
      }
      for (;;) {
        skip();
        if (text[i] !== '"') fail();
        const key = readString();
        if (key === "__proto__") failIndefinitely();
        skip();
        if (text[i] !== ":") fail();
        i += 1;
        result[key] = readValue(depth + 1);
        skip();
        if (text[i] === "}") {
          i += 1;
          return result;
        }
        if (text[i] !== ",") fail();
        i += 1;
        skip();
        if (text[i] === "}") {
          i += 1;
          return result;
        }
      }
    }
    if (ch === "[") {
      i += 1;
      const result: unknown[] = [];
      skip();
      if (text[i] === "]") {
        i += 1;
        return result;
      }
      for (;;) {
        result.push(readValue(depth + 1));
        skip();
        if (text[i] === "]") {
          i += 1;
          return result;
        }
        if (text[i] !== ",") fail();
        i += 1;
        skip();
        if (text[i] === "]") {
          i += 1;
          return result;
        }
      }
    }
    if (ch === '"') return readString();
    for (const [word, value] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return value;
      }
    }
    numberToken.lastIndex = i;
    const match = numberToken.exec(text);
    if (!match) return fail();
    i = numberToken.lastIndex;
    const number = Number(match[0]);
    if (!Number.isFinite(number)) failIndefinitely();
    return number;
  };
  try {
    const value = readValue(0);
    skip();
    if (i !== text.length) fail();
    return { ok: true, value };
  } catch (error) {
    return {
      ok: false,
      definite: error instanceof JsoncFailure && error.definite,
    };
  }
}

/** Substituted configuration text with whether OpenCode substitutes it the same way. */
export interface Substituted {
  readonly text: string;
  readonly certain: boolean;
}

/**
 * `{env:NAME}` and `{file:path}` replaced in the raw text, as OpenCode does
 * before parsing. A missing variable or an unreadable file becomes the
 * empty string. A file path is relative to `directory` (or `~/`). A token
 * on a `//` comment line is left alone. The first pass inserts raw values.
 * When `jsonc-parser` reports an error for the result, OpenCode uses a
 * second pass that JSON-escapes them. The result is `certain` when startup
 * can tell which pass OpenCode uses. That holds when `parseJsonc` accepts
 * the first pass, when its failure is definite or when both passes give
 * the same text.
 */
export function substitute(
  text: string,
  directory: string,
  env: ConfigSources["env"],
): Substituted {
  const withEnv = (escape: boolean): string =>
    text.replace(/\{env:([^}]+)\}/g, (_match, name: string) => {
      const value = env[name] ?? "";
      return escape ? JSON.stringify(value).slice(1, -1) : value;
    });
  const withFiles = (input: string): string => {
    let out = "";
    let cursor = 0;
    for (const match of input.matchAll(/\{file:[^}]+\}/g)) {
      const token = match[0];
      const index = match.index;
      out += input.slice(cursor, index);
      const lineStart = input.lastIndexOf("\n", index - 1) + 1;
      if (input.slice(lineStart, index).trimStart().startsWith("//")) {
        out += token;
        cursor = index + token.length;
        continue;
      }
      const filePath = token.slice("{file:".length, -1);
      const expanded = filePath.startsWith("~/")
        ? path.join(os.homedir(), filePath.slice(2))
        : filePath;
      const resolved = path.isAbsolute(expanded)
        ? expanded
        : path.resolve(directory, expanded);
      let content: string;
      try {
        content = readFileSync(resolved, "utf8").trim();
      } catch {
        content = "";
      }
      out += JSON.stringify(content).slice(1, -1);
      cursor = index + token.length;
    }
    return out + input.slice(cursor);
  };
  // OpenCode expands `{file:}` only when the document itself holds the
  // token (`ConfigVariable.substitute`), so a `{file:}` inside an
  // environment value stays literal in a document without one.
  const expand = text.includes("{file:")
    ? withFiles
    : (input: string): string => input;
  if (!text.includes("{env:")) return { text: expand(text), certain: true };
  const raw = expand(withEnv(false));
  const parsed = parseJsonc(raw);
  if (parsed.ok) return { text: raw, certain: true };
  const escaped = expand(withEnv(true));
  return { text: escaped, certain: parsed.definite || escaped === raw };
}

interface ConfigDocument {
  readonly providers: Record<string, unknown>;
  /**
   * `disabled_providers`, which the host never lists. The IDs are migrated
   * as OpenCode migrates them into `provider.use` deny policies
   * (`ConfigNormalize.normalizePolicies`).
   */
  readonly disabled: readonly string[];
  /**
   * The provider IDs of a V1 `provider` block, which OpenCode migrates into
   * `providers` (`ConfigNormalize`) and startup does not fold.
   */
  readonly legacy: readonly string[];
  /**
   * The provider IDs whose entry OpenCode's provider schema could reject
   * (`ConfigNormalize` drops such an entry and keeps the rest of the
   * document), so this document may not decide their settings.
   */
  readonly rejected: readonly string[];
  /**
   * The policies that can deny a provider, including those OpenCode makes of
   * `enabled_providers` and `disabled_providers`.
   */
  readonly policies: readonly ProviderPolicy[];
}

interface ProviderPolicy {
  readonly action: "provider.use" | "integration.use";
  readonly resource: string;
  readonly effect: "allow" | "deny";
}

/** A document read from one source: absent, unusable, or parsed. */
type ReadResult =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "document"; readonly document: ConfigDocument };

/** OpenCode's V1 provider ID migration (`ConfigMigrateV1.providerID`). */
function migratedProviderID(id: string): string {
  if (id === "azure-cognitive-services") return "azure";
  if (id === "google-vertex-anthropic") return "google-vertex";
  return id;
}

type Check = (value: unknown) => boolean;

const isString = (value: unknown): value is string => typeof value === "string";

const isStringRecord: Check = (value) =>
  isPlainRecord(value) && Object.values(value).every(isString);

const isOneOf =
  (...allowed: readonly unknown[]): Check =>
  (value) =>
    allowed.includes(value);

const isListOf =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);

const isTimeout: Check = (value) =>
  value === false || (typeof value === "number" && Number.isFinite(value));

/**
 * A record with every `required` key and no key missing from `fields`.
 * OpenCode ignores a key its schema does not define, but another release may
 * validate it and drop the entry, so an unknown key must not be accepted.
 */
const closedRecord =
  (
    fields: Readonly<Record<string, Check>>,
    required: readonly string[] = [],
  ): Check =>
  (value) =>
    isPlainRecord(value) &&
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.entries(value).every(([key, item]) => {
      const check = Object.hasOwn(fields, key) ? fields[key] : undefined;
      return check !== undefined && check(item);
    });

const isBoolean = isOneOf(true, false);

/** OpenCode replaces `{identity:<id>}` in a header with that identity's token. */
const isHeaders: Check = (value) =>
  isPlainRecord(value) &&
  Object.values(value).every(
    (item) => isString(item) && !item.includes("{identity:"),
  );

/**
 * Settings of the openai-compatible and OpenAI packages and of this plugin,
 * with the types they document. OpenCode takes any JSON value for them, but
 * a later release may validate them too. `headers` is left out because
 * OpenCode can send it in place of the key.
 */
const packageSettings: Readonly<Record<string, Check>> = {
  apiKey: isString,
  // OpenCode expands `${NAME}` when it resolves a model, which startup does not.
  baseURL: (item) => isString(item) && !item.includes("${"),
  probe: isString,
  allowedTools: isPlainRecord,
  body: isPlainRecord,
  contextManagement: Array.isArray,
  experimental: isPlainRecord,
  extraBody: isPlainRecord,
  forceReasoning: isBoolean,
  include: isListOf(isString),
  includeUsage: isBoolean,
  logitBias: isPlainRecord,
  logprobs: (item) => isBoolean(item) || Number.isSafeInteger(item),
  maxCompletionTokens: Number.isSafeInteger,
  maxToolCalls: Number.isSafeInteger,
  metadata: isStringRecord,
  name: isString,
  native: isPlainRecord,
  organization: isString,
  parallelToolCalls: isBoolean,
  previousResponseId: isString,
  project: isString,
  promptCacheKey: isString,
  promptCacheRetention: isString,
  provider: isString,
  providerOptions: isPlainRecord,
  queryParams: isStringRecord,
  reasoningContext: isString,
  reasoningEffort: isString,
  reasoningMode: isString,
  reasoningSummary: isString,
  safetyIdentifier: isString,
  serviceTier: isString,
  store: isBoolean,
  streamOptions: isPlainRecord,
  strictJsonSchema: isBoolean,
  structuredOutputs: isBoolean,
  supportsStructuredOutputs: isBoolean,
  systemMessageMode: isString,
  textVerbosity: isString,
  topLogprobs: Number.isSafeInteger,
  truncation: isString,
};

/** OpenCode also defines `cache`, which counts as a possible rejection here. */
const validSettings = closedRecord({
  ...packageSettings,
  timeout: isTimeout,
  headerTimeout: isTimeout,
  chunkTimeout: isTimeout,
  compaction: closedRecord({ type: isOneOf("summary", "native") }, ["type"]),
  transport: isOneOf("http", "websocket"),
  encoding: isOneOf("zstd", "gzip", "none"),
  tls: closedRecord({ cert: isString, key: isString, passphrase: isString }, [
    "cert",
    "key",
  ]),
});

/**
 * OpenCode also defines `family`, `compatibility`, `settings`,
 * `capabilities`, `variants` and `cost`, which count as a possible
 * rejection here.
 */
const validModel = closedRecord({
  modelID: isString,
  type: isString,
  name: isString,
  package: isString,
  releaseDate: (item) => isString(item) && /^\d{4}-\d{2}(-\d{2})?$/u.test(item),
  headers: isStringRecord,
  body: isPlainRecord,
  disabled: isBoolean,
  limit: closedRecord({
    context: Number.isSafeInteger,
    input: Number.isSafeInteger,
    output: Number.isSafeInteger,
  }),
  realtime: closedRecord(
    {
      protocol: isString,
      transports: isListOf(isOneOf("webrtc", "websocket")),
      auth: isOneOf("ephemeral", "none", "direct"),
    },
    ["protocol"],
  ),
});

/**
 * Whether startup can tell that OpenCode accepts a `providers.<id>` entry
 * (`ConfigProvider.Info`) and uses its address and key as written. OpenCode
 * drops a rejected entry whole, address and key included. The fields are
 * those of OpenCode 2.6.6, except `canonical` and `compatibility`, which
 * count as a possible rejection, and `identity`, whose token OpenCode sends
 * in place of the entry's key.
 */
export const acceptedProviderEntry = closedRecord({
  name: isString,
  env: isListOf(isString),
  package: isString,
  settings: validSettings,
  headers: isHeaders,
  body: isPlainRecord,
  discovery: closedRecord(
    {
      format: isOneOf("openai", "openrouter", "litellm"),
      path: (item) => isString(item) && /^\/(?![/\\])[^\\\s]*$/u.test(item),
    },
    ["format"],
  ),
  models: (item) =>
    isPlainRecord(item) && Object.values(item).every(validModel),
});

function isProviderPolicy(value: unknown): value is ProviderPolicy {
  return (
    isPlainRecord(value) &&
    (value.action === "provider.use" || value.action === "integration.use") &&
    isString(value.resource) &&
    // The older form of `mcp.use`, `skill.use` and `plugin.use`.
    !(
      value.action === "integration.use" &&
      /^(mcp|skill|plugin):/.test(value.resource)
    ) &&
    (value.effect === "allow" || value.effect === "deny")
  );
}

/** A document's provider policies in OpenCode's order (`normalizePolicies`). */
function providerPolicies(parsed: Record<string, unknown>): ProviderPolicy[] {
  const policies: ProviderPolicy[] = [];
  const enabled = parsed.enabled_providers;
  if (enabled !== undefined) {
    policies.push({ action: "provider.use", resource: "*", effect: "deny" });
    if (Array.isArray(enabled))
      for (const id of enabled.filter(isString))
        policies.push({
          action: "provider.use",
          resource: migratedProviderID(id),
          effect: "allow",
        });
  }
  if (Array.isArray(parsed.disabled_providers))
    for (const id of parsed.disabled_providers.filter(isString))
      policies.push({
        action: "provider.use",
        resource: migratedProviderID(id),
        effect: "deny",
      });
  const experimental = isPlainRecord(parsed.experimental)
    ? parsed.experimental.policies
    : undefined;
  for (const list of [experimental, parsed.policies])
    if (Array.isArray(list)) policies.push(...list.filter(isProviderPolicy));
  return policies;
}

/** OpenCode's policy matcher (`Wildcard.match`). */
function matchesPattern(
  input: string,
  pattern: string,
  ignoreCase: boolean,
): boolean {
  const source = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".")
    .replace(/ \.\*$/, "( .*)?");
  return new RegExp(`^${source}$`, ignoreCase ? "si" : "s").test(
    input.replaceAll("\\", "/"),
  );
}

/**
 * Whether an `integration.use` pattern could match the provider's
 * connection, `<id>` or `<id>#<account>`. Startup cannot see the account.
 */
function mayMatchConnection(resource: string, id: string): boolean {
  if (matchesPattern(id, resource, true)) return true;
  const pattern = resource.toLowerCase().replaceAll("\\", "/");
  const name = id.toLowerCase().replaceAll("\\", "/");
  if (pattern.startsWith(`${name}#`)) return true;
  const wildcard = pattern.search(/[*?]/);
  return (
    wildcard !== -1 && name.startsWith(pattern.slice(0, wildcard).trimEnd())
  );
}

/**
 * Whether a document's policies may deny a provider. Its last matching
 * statement decides. OpenCode ignores case only on Windows, so a deny counts
 * in any case and an allow only in the exact one.
 */
function mayDeny(policies: readonly ProviderPolicy[], id: string): boolean {
  const provider = policies
    .filter(({ action }) => action === "provider.use")
    .reverse()
    .find(({ resource, effect }) =>
      matchesPattern(id, resource, effect === "deny"),
    );
  const integration = policies
    .filter(({ action }) => action === "integration.use")
    .reverse()
    .find(
      ({ resource, effect }) =>
        resource === "*" ||
        (effect === "deny" && mayMatchConnection(resource, id)),
    );
  return provider?.effect === "deny" || integration?.effect === "deny";
}

function parseDocument(
  text: string,
  directory: string,
  env: ConfigSources["env"],
): ReadResult {
  const substituted = substitute(text, directory, env);
  if (!substituted.certain) return { kind: "invalid" };
  const result = parseJsonc(substituted.text);
  // `ConfigNormalize` rejects a whole document only when its root is not an
  // object.
  if (!result.ok || !isPlainRecord(result.value)) return { kind: "invalid" };
  const parsed = result.value;
  const providers = isPlainRecord(parsed.providers) ? parsed.providers : {};
  const disabled = Array.isArray(parsed.disabled_providers)
    ? parsed.disabled_providers.filter(isString).map(migratedProviderID)
    : [];
  const legacy = isPlainRecord(parsed.provider)
    ? Object.keys(parsed.provider).map(migratedProviderID)
    : [];
  const rejected = Object.entries(providers)
    .filter(([, entry]) => !acceptedProviderEntry(entry))
    .map(([id]) => id);
  return {
    kind: "document",
    document: {
      providers,
      disabled,
      legacy,
      rejected,
      policies: providerPolicies(parsed),
    },
  };
}

function readDocument(file: string, env: ConfigSources["env"]): ReadResult {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return isMissing(error) ? { kind: "absent" } : { kind: "invalid" };
  }
  return parseDocument(text, path.dirname(file), env);
}

/** Every provider, or the provider IDs named. */
export type AffectedProviders = "all" | ReadonlySet<string>;

export interface Configuration {
  /** The documents startup folds, lowest priority first. */
  readonly documents: readonly ConfigDocument[];
  /**
   * The providers whose settings a source startup does not fold could set,
   * so their effective base URL, key and probe are not known here.
   */
  readonly unfolded: AffectedProviders;
}

/** The global project, which OpenCode gives no overlay (`Project.ID.global`). */
const GLOBAL_PROJECT_ID = "global";

/**
 * The provider IDs the project's overlay directory
 * (`<global>/project/<project id>`) sets or disables. OpenCode loads it
 * above the project's own files when its `project_overlay` flag is on. The
 * flag depends on config, `OPENCODE_FLAGS` and the release channel, which
 * startup cannot resolve, so the overlay counts whenever it exists. The
 * result is `all` when the project ID is missing or not a single path
 * segment, when the overlay cannot be checked, read or parsed or when it
 * denies a pattern or an integration. Its policies by name go to `policies`.
 */
function overlayProviders(
  globalDirectory: string,
  projectID: unknown,
  env: ConfigSources["env"],
  policies: ProviderPolicy[],
): AffectedProviders {
  if (
    !isString(projectID) ||
    projectID.length === 0 ||
    projectID === "." ||
    projectID === ".." ||
    /[/\\]/.test(projectID)
  )
    return "all";
  if (projectID === GLOBAL_PROJECT_ID) return new Set();
  const directory = path.join(globalDirectory, "project", projectID);
  const kind = pathKind(directory);
  if (kind === "unknown") return "all";
  if (kind !== "directory") return new Set();
  const ids = new Set<string>();
  for (const file of FILE_NAMES) {
    const result = readDocument(path.join(directory, file), env);
    if (result.kind === "invalid") return "all";
    if (result.kind === "absent") continue;
    const { providers, legacy, disabled } = result.document;
    for (const policy of result.document.policies) {
      if (policy.effect === "allow") continue;
      if (policy.action !== "provider.use" || /[*?]/.test(policy.resource))
        return "all";
      policies.push(policy);
    }
    for (const id of [...Object.keys(providers), ...legacy, ...disabled])
      ids.add(id);
  }
  return ids;
}

/**
 * Whether a macOS managed preference plist OpenCode would load may exist.
 * It needs `plutil` to convert, so startup does not read it and cannot
 * tell which providers it sets. A path that cannot be checked counts as
 * present.
 */
function hasManagedPreferences(paths: readonly string[]): boolean {
  return paths.some((file) => {
    const kind = pathKind(file);
    return kind === "file" || kind === "unknown";
  });
}

/**
 * The directories OpenCode walks for project configuration
 * (`ConfigDiscovery.discover`). These are the project directory and every
 * parent up to the filesystem root, nearest first. When the project
 * directory is the system or global configuration directory, it is the
 * only one.
 */
function projectDirectories(
  cwd: string,
  configDirectories: readonly string[],
  resolve: (input: string) => string,
): string[] {
  if (configDirectories.map(resolve).includes(resolve(cwd))) return [cwd];
  const directories: string[] = [];
  let current = cwd;
  for (;;) {
    directories.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return directories;
}

/**
 * The configuration documents, substituted and parsed, in the order
 * OpenCode 2.4.5 and 2.4.6 merge them (`Config.load`), which startup
 * assumes for every later release too. A later document
 * overrides an earlier one. The sources are, lowest priority first:
 *
 * 1. `opencode.json(c)` in the global directory. That is
 *    `OPENCODE_CONFIG_DIR` when set, else `$XDG_CONFIG_HOME/opencode`, else
 *    `~/.config/opencode`.
 * 2. The file `OPENCODE_CONFIG` names.
 * 3. `opencode.json(c)` in the project directory and every parent, the
 *    root first.
 * 4. `.opencode/opencode.json(c)` in the same directories, the root first.
 * 5. The project's overlay directory, which is not folded (see
 *    `overlayProviders`).
 * 6. `OPENCODE_CONFIG_CONTENT`.
 * 7. `opencode.json(c)` in the system directory (`/Library/Application
 *    Support/opencode`, `/etc/opencode` or `%ProgramData%\opencode`).
 * 8. On macOS, the MDM managed preference plist, which is not folded.
 * 9. On Windows, from OpenCode 2.6.0, Group Policy, which is not folded
 *    (see `readsGroupPolicy`).
 *
 * `OPENCODE_CONFIG_PROJECT_DISABLE` set to `1` or `true` turns off 3 to 5.
 * Its alias `OPENCODE_DISABLE_PROJECT_CONFIG` counts only when it is
 * unset. A project entry that resolves to the global or system directory
 * or to a file in one is left out of 3 and 4, as OpenCode does.
 *
 * `unfolded` names the providers whose effective settings startup cannot
 * establish. It is every provider when the host's fold is not the one
 * reproduced here (`hostFoldMatches`), when a managed preference plist may
 * exist, when the host may read Group Policy, or when a config path cannot
 * be checked, read or parsed. It names a provider when the overlay sets or
 * disables it, when a V1 `provider` block sets it, when a policy may deny it
 * or when OpenCode's provider schema could reject one of its entries.
 * Integration (Console) documents and well-known documents load below 1, so
 * a setting that 1 to 9 set wins over theirs. Their policies outrank those
 * of 1 to 9, and an `identity` or a header only they set still applies.
 * Startup cannot see either.
 */
export function readConfiguration(sources: ConfigSources): Configuration {
  const { env, cwd } = sources;
  const platform = sources.platform ?? process.platform;
  const home = sources.home ?? os.homedir();
  const globalDirectory = path.resolve(
    env["OPENCODE_CONFIG_DIR"] ||
      path.join(
        env["XDG_CONFIG_HOME"] || path.join(home, ".config"),
        "opencode",
      ),
  );
  const system = path.resolve(
    sources.systemDirectory ?? systemDirectory(platform, env),
  );
  const projectEnabled = !truthy(
    env["OPENCODE_CONFIG_PROJECT_DISABLE"] ??
      env["OPENCODE_DISABLE_PROJECT_CONFIG"],
  );

  const documents: ConfigDocument[] = [];
  let all = !hostFoldMatches(sources.app, env);
  const affected = new Set<string>();
  const overlayPolicies: ProviderPolicy[] = [];
  const add = (result: ReadResult): void => {
    if (result.kind === "invalid") all = true;
    if (result.kind !== "document") return;
    documents.push(result.document);
    for (const id of result.document.legacy) affected.add(id);
    for (const id of result.document.rejected) affected.add(id);
  };
  const readDirectory = (directory: string): void => {
    for (const name of FILE_NAMES)
      add(readDocument(path.join(directory, name), env));
  };
  /** Whether `directory` is one, marking every provider when it cannot be checked. */
  const isDirectory = (directory: string): boolean => {
    const kind = pathKind(directory);
    if (kind === "unknown") all = true;
    return kind === "directory";
  };
  const resolve = (input: string): string => {
    const resolved = resolvePath(input);
    if (resolved !== undefined) return resolved;
    all = true;
    return path.resolve(input);
  };

  readDirectory(globalDirectory);
  const explicit = env["OPENCODE_CONFIG"];
  if (explicit) add(readDocument(path.resolve(explicit), env));

  if (projectEnabled) {
    const configDirectories = [system, globalDirectory];
    const testHome = env["OPENCODE_TEST_HOME"] ?? home;
    const globalRoots = [
      ...configDirectories,
      path.join(testHome, ".claude"),
      path.join(testHome, ".agents"),
    ].map(resolve);
    const globalFiles = configDirectories
      .flatMap((directory) =>
        FILE_NAMES.map((name) => path.join(directory, name)),
      )
      .map(resolve);
    const isGlobal = (resolved: string): boolean =>
      globalRoots.includes(resolved) || globalFiles.includes(resolved);
    const rootFirst = projectDirectories(
      cwd,
      configDirectories,
      resolve,
    ).reverse();
    const visible = (directory: string, name: string): boolean =>
      !isGlobal(resolve(path.join(resolve(directory), name)));
    for (const directory of rootFirst)
      for (const name of FILE_NAMES)
        if (visible(directory, name))
          add(readDocument(path.join(directory, name), env));
    for (const directory of rootFirst) {
      const dotDirectory = path.join(directory, ".opencode");
      if (visible(directory, ".opencode") && isDirectory(dotDirectory))
        readDirectory(dotDirectory);
    }
    const overlay = overlayProviders(
      globalDirectory,
      sources.projectID,
      env,
      overlayPolicies,
    );
    if (overlay === "all") all = true;
    else for (const id of overlay) affected.add(id);
  }

  const content = env["OPENCODE_CONFIG_CONTENT"];
  if (content) add(parseDocument(content, cwd, env));

  if (isDirectory(system)) readDirectory(system);
  const preferences =
    sources.preferences ??
    (platform === "darwin" ? preferencePaths(currentUser()) : []);
  if (hasManagedPreferences(preferences)) all = true;
  if (readsGroupPolicy(platform, sources.app)) all = true;

  for (const id of documents.flatMap((each) => Object.keys(each.providers)))
    if (
      mayDeny(overlayPolicies, id) ||
      documents.some(({ policies }) => mayDeny(policies, id))
    )
      affected.add(id);

  return { documents, unfolded: all ? "all" : affected };
}

function isHttpURL(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** String headers merged by case-insensitive name (`Provider.mergeHeaders`). */
function mergeHeaders(
  base: Readonly<Record<string, string>>,
  overlay: unknown,
): Record<string, string> {
  if (!isPlainRecord(overlay)) return { ...base };
  const merged = new Map<string, [string, string]>();
  for (const [name, value] of [
    ...Object.entries(base),
    ...Object.entries(overlay),
  ])
    if (isString(value)) merged.set(name.toLowerCase(), [name, value]);
  return Object.fromEntries(merged.values());
}

/**
 * The entries startup discovery may read. In each, `settings.probe` is the
 * Actualyze probe, `settings.baseURL` is an http(s) URL and
 * `settings.apiKey` is present. Settings of the same provider in a later
 * document override those of an earlier one key by key, as OpenCode merges
 * them. A provider the refresher never targets is left out too. That is
 * one named in `disabled_providers` by any document and the never-probed
 * ids. An entry is `confirmed` unless `readConfiguration` lists its
 * provider as unfolded or the environment holds another key for it.
 */
export function readConfiguredEntries(
  sources: ConfigSources,
): ConfiguredEntry[] {
  const merged = new Map<
    string,
    {
      settings: Record<string, unknown>;
      headers: Record<string, string>;
      variables: readonly string[];
    }
  >();
  const disabled = new Set<string>();
  const { documents, unfolded } = readConfiguration(sources);
  for (const document of documents) {
    for (const id of document.disabled) disabled.add(id);
    for (const [providerID, entry] of Object.entries(document.providers)) {
      if (!isPlainRecord(entry)) continue;
      const previous = merged.get(providerID);
      const settings = isPlainRecord(entry.settings) ? entry.settings : {};
      merged.set(providerID, {
        settings: { ...(previous?.settings ?? {}), ...settings },
        headers: mergeHeaders(previous?.headers ?? {}, entry.headers),
        variables: Array.isArray(entry.env)
          ? entry.env.filter(isString)
          : (previous?.variables ??
            (providerID === ACTUALYZE_INTEGRATION_ID ? [ACTUALYZE_ENV] : [])),
      });
    }
  }
  const entries: ConfiguredEntry[] = [];
  for (const [providerID, { settings, headers, variables }] of merged) {
    if (NEVER_PROBED_PROVIDER_IDS.has(providerID) || disabled.has(providerID))
      continue;
    if (settings.probe !== ACTUALYZE_PROBE_ID) continue;
    const configured = nonEmptyString(settings.baseURL);
    if (!configured) continue;
    // An entry with a placeholder is never confirmed, but its stored
    // inventory is filed under the expanded address.
    const baseURL = expandBaseURL(configured, settings.region, sources.env);
    if (!isHttpURL(baseURL)) continue;
    const apiKey = nonEmptyString(settings.apiKey);
    if (!apiKey) continue;
    // OpenCode uses the first set variable of the provider's last `env` list
    // before `settings.apiKey`.
    const fromEnvironment = variables
      .map((name) => sources.env[name])
      .find((value) => !!value);
    const replaced =
      fromEnvironment !== undefined && fromEnvironment !== apiKey;
    entries.push({
      providerID,
      baseURL,
      apiKey,
      probe: ACTUALYZE_PROBE_ID,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      confirmed: unfolded !== "all" && !unfolded.has(providerID) && !replaced,
    });
  }
  return entries;
}

export interface StartupDeps {
  readonly entries: readonly ConfiguredEntry[];
  readonly store: DiscoveryStore;
  readonly state: TransformState;
  /** 0 disables the network step; stored inventories are still served. */
  readonly timeoutMs: number;
  /**
   * The value of the Actualyze integration's environment variable
   * (`ACTUALYZE_API_KEY`), when set: the binding of the `actualyze` entry
   * whose key is that value is also looked up and seeded under the
   * integration credential the host resolves.
   */
  readonly integrationEnvKey?: string | undefined;
  readonly discover?: (
    target: DiscoveryTarget,
    signal: AbortSignal,
  ) => Promise<DiscoveryResult>;
  /** Called for each binding this start discovered, to persist it. */
  readonly persist?: (binding: Binding) => Promise<void>;
}

export type StartupOutcome =
  | { readonly providerID: string; readonly source: "stored" }
  | { readonly providerID: string; readonly source: "discovered" }
  | {
      readonly providerID: string;
      readonly source: "failed";
      readonly reason: string;
    }
  | {
      readonly providerID: string;
      readonly source: "skipped";
      /** `budget`: `timeoutMs` is 0; `unconfirmed`: the entry is not `confirmed`. */
      readonly reason: "budget" | "unconfirmed";
    };

/**
 * The integration credential fingerprint the refresher computes for the
 * Actualyze integration's environment connection (`server.ts`
 * `activeCredential`: `env:<name>` and the key), so a binding seeded under
 * it is the one the first sync looks up when the host resolves that
 * connection, instead of being dropped and rediscovered with the same key.
 */
export function environmentCredential(key: string): `integration:${string}` {
  return `integration:${fingerprint(
    "connection",
    `env:${ACTUALYZE_ENV}\n${key}`,
  )}`;
}

/** The binding whose discovery completed last, `first` when they tie. */
function newerBinding(
  first: Binding | undefined,
  second: Binding | undefined,
): Binding | undefined {
  if (!first || !second) return first ?? second;
  return Date.parse(second.inventory.completedAt) >
    Date.parse(first.inventory.completedAt)
    ? second
    : first;
}

/**
 * Serve each configured entry before the first model transform: its stored
 * binding when the store holds one for the entry's endpoint and key, else,
 * for a `confirmed` entry only, the result of one discovery job against the
 * entry's own base URL with the entry's own key, started through the store
 * so it shares an in-flight job for the same key, honours the store's
 * throttle and the server's retry hint, and records a failure as every other
 * discovery does. The entries run concurrently, each bounded by
 * `timeoutMs`, so `setup` waits at most one budget. A failure or timeout
 * changes nothing else; the refresher discovers later as before.
 *
 * A binding is filed under the entry's `settings.apiKey` credential. For the
 * `actualyze` provider whose key is also the integration's environment key,
 * it can be filed under that credential instead, so a stored binding is
 * looked up under both and the newer one served, and a discovered one is
 * seeded under both. The first sync keeps whichever the host resolves and
 * replaces the other.
 */
export async function startupDiscovery(
  deps: StartupDeps,
): Promise<StartupOutcome[]> {
  const discover = deps.discover ?? discoverProvider;
  const serve = async (entry: ConfiguredEntry): Promise<StartupOutcome> => {
    const keys = targetKeys({
      providerID: entry.providerID,
      baseURL: normalizeBaseURL(entry.baseURL),
      probe: entry.probe,
      apiKey: entry.apiKey,
      headers: entry.headers,
    });
    // The host resolves the integration's environment connection before
    // `settings.apiKey`, so when both hold the same key, a session files the
    // inventory for this key and endpoint under the environment credential
    // and leaves an older one under `settings.apiKey` as it is.
    const environment =
      entry.providerID === ACTUALYZE_INTEGRATION_ID &&
      deps.integrationEnvKey !== undefined &&
      deps.integrationEnvKey === entry.apiKey
        ? environmentCredential(entry.apiKey)
        : undefined;
    const storedForEnvironment = (): Binding | undefined => {
      if (environment === undefined) return undefined;
      const { key } = credentialKeys(keys, environment);
      deps.store.verify(key, environment);
      const binding = deps.store.served(key);
      return binding?.credential === environment ? binding : undefined;
    };
    const stored = newerBinding(
      deps.store.served(keys.key),
      storedForEnvironment(),
    );
    if (stored) {
      deps.state.active.set(entry.providerID, stored);
      return { providerID: entry.providerID, source: "stored" };
    }
    if (!entry.confirmed)
      return {
        providerID: entry.providerID,
        source: "skipped",
        reason: "unconfirmed",
      };
    if (deps.timeoutMs <= 0)
      return {
        providerID: entry.providerID,
        source: "skipped",
        reason: "budget",
      };
    const target: DiscoveryTarget = {
      providerID: entry.providerID,
      baseURL: entry.baseURL,
      apiKey: entry.apiKey,
      probe: entry.probe,
      ...(entry.headers ? { headers: entry.headers } : {}),
    };
    const started = deps.store.start(keys.key, {
      credential: "settings",
      endpointKey: keys.endpointKey,
      providerID: entry.providerID,
      timeoutMs: deps.timeoutMs,
      run: (signal) => discover(target, signal),
    });
    if (started === "throttled")
      return {
        providerID: entry.providerID,
        source: "failed",
        reason: "throttled",
      };
    await deps.store.settled(keys.key);
    const binding = deps.store.served(keys.key);
    if (!binding)
      return {
        providerID: entry.providerID,
        source: "failed",
        reason: deps.store.state(keys.key)?.failure?.kind ?? "error",
      };
    const seeded: Binding[] = [binding];
    if (environment !== undefined) {
      const twin: Binding = {
        ...binding,
        key: credentialKeys(keys, environment).key,
        credential: environment,
      };
      deps.store.seed(twin);
      seeded.push(twin);
    }
    deps.state.active.set(entry.providerID, binding);
    if (deps.persist) {
      for (const each of seeded) {
        try {
          await deps.persist(each);
        } catch {
          // Storage is a cache; the refresher persists again later.
        }
      }
    }
    return { providerID: entry.providerID, source: "discovered" };
  };
  return Promise.all(deps.entries.map(serve));
}
