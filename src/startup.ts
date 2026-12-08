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
 * The sources, their order and the substitutions mirror OpenCode 2.4.6
 * (`packages/core/src/config.ts` `load`, `config/discovery.ts`,
 * `config/variable.ts`); see `readConfiguration`. `{env:NAME}` and
 * `{file:path}` are replaced in the raw text of each document before it is
 * parsed, a file path relative to that document's directory, a missing
 * value as the empty string; comments and trailing commas are accepted.
 *
 * A request is sent only for an entry whose base URL, key and probe no
 * source the plugin cannot fold could set: the macOS managed preferences
 * plist, the per-project overlay directory, a V1 `provider` block, or a
 * file that exists but cannot be read or parsed. Such an entry is still
 * served from storage, which sends nothing. Integration (Console) and
 * well-known documents are not read: they load below every file source
 * startup reads, so they cannot replace a setting those sources set.
 */
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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
   * No source the plugin cannot fold could set this provider's settings, so
   * its base URL, key and probe are the ones OpenCode's effective
   * configuration will have. Only a confirmed entry is discovered.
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
 * (`ConfigDiscovery.preferencePaths`); the first present one is loaded.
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

function isMissing(error: unknown): boolean {
  const code =
    error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** `realpath`, or the absolute path when it cannot be resolved. */
function resolvePath(input: string): string {
  const absolute = path.resolve(input);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function isDirectory(input: string): boolean {
  try {
    return statSync(input).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Make JSONC text parseable by `JSON.parse`: drop `//` and `/* *\/`
 * comments and trailing commas outside strings, as OpenCode's parser
 * (`jsonc-parser` with `allowTrailingComma`) accepts them.
 */
export function stripJsonComments(text: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i] ?? "";
    const next = text[i + 1] ?? "";
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (ch === ",") {
      // A comma followed only by whitespace or comments and then a closing
      // bracket is a trailing comma.
      let j = i + 1;
      for (;;) {
        while (j < text.length && /\s/.test(text[j] ?? "")) j += 1;
        if (text[j] === "/" && text[j + 1] === "/") {
          while (j < text.length && text[j] !== "\n") j += 1;
          continue;
        }
        if (text[j] === "/" && text[j + 1] === "*") {
          const end = text.indexOf("*/", j + 2);
          j = end === -1 ? text.length : end + 2;
          continue;
        }
        break;
      }
      if (text[j] === "}" || text[j] === "]") {
        i += 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * `{env:NAME}` and `{file:path}` replaced in the raw text, as OpenCode does
 * before parsing: a missing variable or an unreadable file becomes the
 * empty string; a file path is relative to `directory` (or `~/`); a token
 * on a `//` comment line is left alone. The first pass inserts raw values;
 * when the result does not parse, the second pass JSON-escapes them.
 */
export function substitute(
  text: string,
  directory: string,
  env: ConfigSources["env"],
): string {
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
      let content = "";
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
  const raw = withFiles(withEnv(false));
  if (!text.includes("{env:")) return raw;
  try {
    JSON.parse(stripJsonComments(raw));
    return raw;
  } catch {
    return withFiles(withEnv(true));
  }
}

interface ConfigDocument {
  readonly providers: Record<string, unknown>;
  /** `disabled_providers`, which the host never lists. */
  readonly disabled: readonly string[];
  /**
   * The provider IDs of a V1 `provider` block, which OpenCode migrates into
   * `providers` (`ConfigNormalize`) and startup does not fold.
   */
  readonly legacy: readonly string[];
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

function parseDocument(
  text: string,
  directory: string,
  env: ConfigSources["env"],
): ReadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(substitute(text, directory, env)));
  } catch {
    return { kind: "invalid" };
  }
  if (!isPlainRecord(parsed)) return { kind: "invalid" };
  const providers = isPlainRecord(parsed.providers) ? parsed.providers : {};
  const disabled = Array.isArray(parsed.disabled_providers)
    ? parsed.disabled_providers.filter(
        (id): id is string => typeof id === "string",
      )
    : [];
  const legacy = isPlainRecord(parsed.provider)
    ? Object.keys(parsed.provider).map(migratedProviderID)
    : [];
  return { kind: "document", document: { providers, disabled, legacy } };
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

/**
 * The provider IDs the per-project overlay directories
 * (`<global>/project/<project id>`) set. OpenCode loads the current
 * project's one above the project's own files when its `project_overlay`
 * flag is on, which config, `OPENCODE_FLAGS` and the release channel decide;
 * startup knows neither the flag nor the project ID, so every overlay
 * directory counts. `all` when one cannot be listed, read or parsed.
 */
function overlayProviders(
  globalDirectory: string,
  env: ConfigSources["env"],
): AffectedProviders {
  const root = path.join(globalDirectory, "project");
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (error) {
    return isMissing(error) ? new Set() : "all";
  }
  const ids = new Set<string>();
  for (const name of names) {
    for (const file of FILE_NAMES) {
      const result = readDocument(path.join(root, name, file), env);
      if (result.kind === "invalid") return "all";
      if (result.kind === "absent") continue;
      for (const id of Object.keys(result.document.providers)) ids.add(id);
      for (const id of result.document.legacy) ids.add(id);
    }
  }
  return ids;
}

/**
 * Whether a macOS managed preference plist OpenCode would load exists. It
 * needs `plutil` to convert, so startup does not read it and cannot tell
 * which providers it sets. A path that cannot be checked counts as present.
 */
function hasManagedPreferences(paths: readonly string[]): boolean {
  for (const file of paths) {
    try {
      if (statSync(file).isFile()) return true;
    } catch (error) {
      if (!isMissing(error)) return true;
    }
  }
  return false;
}

/**
 * The directories OpenCode walks for project configuration
 * (`ConfigDiscovery.discover`): the project directory and every parent up
 * to the filesystem root, nearest first, or the project directory alone
 * when it is the system or global configuration directory.
 */
function projectDirectories(
  cwd: string,
  configDirectories: readonly string[],
): string[] {
  if (configDirectories.map(resolvePath).includes(resolvePath(cwd)))
    return [cwd];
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
 * OpenCode 2.4.6 merges them (`Config.load`, a later one overriding an
 * earlier one), with the providers that sources startup does not fold
 * could set:
 *
 * 1. the global directory's `opencode.json(c)` (`OPENCODE_CONFIG_DIR`,
 *    else `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`);
 * 2. the file `OPENCODE_CONFIG` names;
 * 3. `opencode.json(c)` in the project directory and every parent, the
 *    root first;
 * 4. `.opencode/opencode.json(c)` in the same directories, the root first;
 * 5. the per-project overlay directories (not folded; see
 *    `overlayProviders`);
 * 6. `OPENCODE_CONFIG_CONTENT`;
 * 7. the system directory's `opencode.json(c)` (`/Library/Application
 *    Support/opencode`, `/etc/opencode`, `%ProgramData%\opencode`);
 * 8. on macOS, the MDM managed preference plist (not folded: every
 *    provider when one exists).
 *
 * `OPENCODE_CONFIG_PROJECT_DISABLE` (or `OPENCODE_DISABLE_PROJECT_CONFIG`)
 * turns off 3 to 5. A project entry that resolves to the global or system
 * directory, or to a file in one, is left out of 3 and 4, as OpenCode
 * does. A file that exists but cannot be read or parsed, or that has a V1
 * `provider` block, is not folded either. Managed policies, integration
 * (Console) documents and well-known documents load below 1, so a setting
 * that 1 to 8 set wins over theirs.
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
  let all = false;
  const affected = new Set<string>();
  const add = (result: ReadResult): void => {
    if (result.kind === "invalid") all = true;
    if (result.kind !== "document") return;
    documents.push(result.document);
    for (const id of result.document.legacy) affected.add(id);
  };
  const readDirectory = (directory: string): void => {
    for (const name of FILE_NAMES)
      add(readDocument(path.join(directory, name), env));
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
    ].map(resolvePath);
    const globalFiles = configDirectories
      .flatMap((directory) =>
        FILE_NAMES.map((name) => path.join(directory, name)),
      )
      .map(resolvePath);
    const isGlobal = (resolved: string): boolean =>
      globalRoots.includes(resolved) || globalFiles.includes(resolved);
    const rootFirst = projectDirectories(cwd, configDirectories).reverse();
    const visible = (directory: string, name: string): boolean =>
      !isGlobal(resolvePath(path.join(resolvePath(directory), name)));
    for (const directory of rootFirst)
      for (const name of FILE_NAMES)
        if (visible(directory, name))
          add(readDocument(path.join(directory, name), env));
    for (const directory of rootFirst) {
      const dotDirectory = path.join(directory, ".opencode");
      if (visible(directory, ".opencode") && isDirectory(dotDirectory))
        readDirectory(dotDirectory);
    }
    const overlay = overlayProviders(globalDirectory, env);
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

/**
 * The entries startup discovery may read: `settings.probe` is the Actualyze
 * probe, `settings.baseURL` is an http(s) URL, and `settings.apiKey` is
 * present. Settings of the same provider in a later document override
 * those of an earlier one key by key, as OpenCode merges them. A provider
 * the refresher never targets is left out too: one named in
 * `disabled_providers` by any document, and the never-probed ids. An entry
 * is `confirmed` unless a source startup does not fold could set its
 * provider's settings.
 */
export function readConfiguredEntries(
  sources: ConfigSources,
): ConfiguredEntry[] {
  const merged = new Map<
    string,
    { settings: Record<string, unknown>; headers: unknown }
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
        headers: entry.headers ?? previous?.headers,
      });
    }
  }
  const entries: ConfiguredEntry[] = [];
  for (const [providerID, { settings, headers }] of merged) {
    if (NEVER_PROBED_PROVIDER_IDS.has(providerID) || disabled.has(providerID))
      continue;
    if (settings.probe !== ACTUALYZE_PROBE_ID) continue;
    const baseURL = nonEmptyString(settings.baseURL);
    if (!baseURL || !isHttpURL(baseURL)) continue;
    const apiKey = nonEmptyString(settings.apiKey);
    if (!apiKey) continue;
    const stringHeaders = isPlainRecord(headers)
      ? Object.fromEntries(
          Object.entries(headers).filter(
            (pair): pair is [string, string] => typeof pair[1] === "string",
          ),
        )
      : undefined;
    entries.push({
      providerID,
      baseURL,
      apiKey,
      probe: ACTUALYZE_PROBE_ID,
      ...(stringHeaders && Object.keys(stringHeaders).length > 0
        ? { headers: stringHeaders }
        : {}),
      confirmed: unfolded !== "all" && !unfolded.has(providerID),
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
   * (`ACTUALYZE_API_KEY`), when set: the `actualyze` entry whose key is that
   * value is also seeded under the integration credential the host resolves.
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
    "integration",
    `env:${ACTUALYZE_ENV}\n${key}`,
  )}`;
}

/**
 * Serve each configured entry before the first model transform: its stored
 * binding when the store holds one for the entry's endpoint and key, else,
 * for a `confirmed` entry only, the result of one discovery job against
 * the entry's own base URL with
 * the entry's own key, started through the store so it shares an in-flight
 * job for the same key, honours the store's throttle and the server's
 * retry hint, and records a failure as every other discovery does. The
 * entries run concurrently, each bounded by `timeoutMs`, so `setup` waits
 * at most one budget. A failure or timeout changes nothing else; the
 * refresher discovers later as before. The binding is served as the entry's
 * `settings.apiKey` credential, and, for the `actualyze` provider whose key
 * is the integration's environment key, seeded under that credential too;
 * the first sync keeps whichever the host resolves and replaces the other.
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
    const stored = deps.store.served(keys.key);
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
    if (
      entry.providerID === ACTUALYZE_INTEGRATION_ID &&
      deps.integrationEnvKey !== undefined &&
      deps.integrationEnvKey === entry.apiKey
    ) {
      const credential = environmentCredential(entry.apiKey);
      const twin: Binding = {
        ...binding,
        key: credentialKeys(keys, credential).key,
        credential,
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
