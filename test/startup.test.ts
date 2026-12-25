import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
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
import { createTransformState } from "../src/transform";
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

describe("acceptedProviderEntry", () => {
  it("accepts the fields it checks with the host's types and ignores keys the host schema does not define", () => {
    expect(
      acceptedProviderEntry({
        name: "Actualyze",
        package: "aisdk:@ai-sdk/openai-compatible",
        env: ["ACTUALYZE_API_KEY"],
        headers: { "x-team": "t" },
        body: { any: [1, { x: null }] },
        settings: {
          baseURL: BASE,
          apiKey: "k",
          probe: ACTUALYZE_PROBE_ID,
          timeout: false,
          chunkTimeout: 1000,
          transport: "http",
          encoding: "gzip",
          compaction: { type: "native" },
          tls: { cert: "c", key: "k" },
        },
        models: {
          m: {
            name: "M",
            limit: { context: 4096, output: 256 },
            releaseDate: "2026-01",
            disabled: false,
          },
        },
        notAField: { anything: true },
      }),
    ).toBe(true);
  });

  it.each([
    ["a non-object entry", []],
    ["a non-string name", { name: 1 }],
    ["a non-string header", { headers: { "x-team": 1 } }],
    ["a string timeout", { settings: { timeout: "5s" } }],
    ["an unknown transport", { settings: { transport: "grpc" } }],
    ["a tls block without a key", { settings: { tls: { cert: "c" } } }],
    ["a cache block, which is not checked", { settings: { cache: {} } }],
    ["canonical, which is not checked", { canonical: "openai" }],
    ["a fractional limit", { models: { m: { limit: { context: 1.5 } } } }],
    ["a model cost, which is not checked", { models: { m: { cost: {} } } }],
    ["a malformed release date", { models: { m: { releaseDate: "2026" } } }],
  ])("counts %s as a possible rejection", (_name, entry) => {
    expect(acceptedProviderEntry(entry)).toBe(false);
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
      documents: [{ providers: {}, disabled: [], legacy: [], rejected: [] }],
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
