#!/usr/bin/env node
// Load test: installs the packed plugin in a real, standalone OpenCode and
// fails unless OpenCode itself shows that both halves loaded and work.
//
//   node scripts/load-test.mjs [--tarball <file>] [--host <version>]... [--keep]
//
//   --tarball <file>   test this package; without it, `npm pack` builds one
//   --host <version>   OpenCode version, `oldest` or `newest`; repeatable
//                      (default: both)
//   --keep             keep the scratch folder
//
// OpenCode starts normally when a plugin fails to load, and says nothing at
// all when a package has no TUI entry file, so an exit code of 0 proves
// nothing here. For each host the test installs the package from a local npm
// registry, as OpenCode installs a plugin its configuration names, and checks
//
//   - the server half: OpenCode's plugin list shows the package's version,
//     its log names dist/server.js of that copy, and it logged no failure;
//   - the TUI half: /actualyze exists and lists the mock server's models;
//   - that a one-shot `opencode run` with one of those models is answered.
//
// It then removes dist/server.js and dist/tui.js from copies of the package
// and requires each copy to be reported as not loaded.
//
// The test writes only to a new folder under the OS temp directory, builds
// the package from a copy of the repository there, and removes the folder on
// every way out, signals included. It never runs the `opencode` on PATH: it
// installs its own copy and starts it with an environment built from scratch
// (own HOME, XDG folders and TMPDIR) and always with --standalone, so it does
// not use a running OpenCode. It stops only processes it started. Models come
// from the Actualyze mock in live-harness.mjs on a free port, with the mock's
// synthetic key.

import { Buffer } from "node:buffer";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, URL } from "node:url";
import { launchTerminal } from "tuistory";
import { mock, mockKey } from "./live-harness.mjs";

const PLUGIN = "opencode-actualyze";
/** The oldest OpenCode the README names as supported. */
const OLDEST_HOST = "2.0.26";
const NPM_REGISTRY = "https://registry.npmjs.org";
const LOOPBACK = "127.0.0.1";
/** A model only the Actualyze mock serves, and its name in the TUI. */
const MODEL = "actualyze/team-coder";
const MODEL_NAME = "Team Coder";

const INSTALL_TIMEOUT_MS = 180_000;
const READY_TIMEOUT_MS = 60_000;
const LOAD_TIMEOUT_MS = 60_000;
/** How long a missing /actualyze command is waited for. */
const COMMAND_TIMEOUT_MS = 20_000;
const RUN_TIMEOUT_MS = 90_000;

/** Host log lines that report a plugin failure. */
const LOG_PROBLEM =
  /failed to load plugin|plugin operation failed|failed to install/i;

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
function check(label, ok, detail = "") {
  if (!ok) failures += 1;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`,
  );
  return ok;
}

/** Poll `probe` until it returns a truthy value or `timeout` passes. */
async function until(probe, timeout) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await probe();
    if (value || Date.now() >= deadline) return value;
    await sleep(250);
  }
}

// ── Processes ───────────────────────────────────────────────────────────

/** Leaders of the process groups this test started and has not seen end. */
const groups = new Set();
/** Terminals that are starting and whose process group is not known yet. */
const launches = new Set();
/** Set once cleanup starts, so nothing new is started behind it. */
let stopping = false;

function assertRunning() {
  if (stopping) throw new Error("interrupted");
}

/** Signal a process group. False when it no longer exists. */
function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

const killGroup = (pid) => signalGroup(pid, "SIGKILL");

/** End a process group, by force after 5 seconds. True when it is gone. */
async function endGroup(pid) {
  signalGroup(pid, "SIGTERM");
  const gone = async () => !signalGroup(pid, 0);
  if (!(await until(gone, 5_000))) killGroup(pid);
  const ended = await until(gone, 5_000);
  if (ended) groups.delete(pid);
  return ended;
}

/** Run a command in its own process group with exactly the environment `env`. */
function run(command, args, { cwd, env, timeout }) {
  assertRunning();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.once("error", reject);
    if (child.pid === undefined) return;
    groups.add(child.pid);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => killGroup(child.pid), timeout);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      // Nothing the command left behind outlives it.
      killGroup(child.pid);
      groups.delete(child.pid);
      resolve({ code: code ?? signal, stdout, stderr });
    });
  });
}

// ── The package and the registry ────────────────────────────────────────

function readManifest(tarball) {
  return JSON.parse(
    execFileSync("tar", ["-xzOf", tarball, "package/package.json"], {
      encoding: "utf8",
    }),
  );
}

/** Top-level entries of the repository a build does not need. */
const NOT_COPIED = /^(?:node_modules|dist|coverage|\.git|\.env.*)$/;

/**
 * Build the package with `npm pack`, as a release does, from a copy of the
 * repository. The repository's own dist/, which a developer's OpenCode may
 * be loading, stays as it is.
 */
async function pack(scratch, destination) {
  const source = path.join(scratch, "source");
  await mkdir(source);
  for (const name of readdirSync(REPO)) {
    const from = path.join(REPO, name);
    // The temp directory may be the repository or lie inside it.
    const isOrHoldsScratch = `${scratch}${path.sep}`.startsWith(
      realpathSync(from) + path.sep,
    );
    if (!NOT_COPIED.test(name) && !isOrHoldsScratch)
      await cp(from, path.join(source, name), { recursive: true });
  }
  await symlink(
    path.join(REPO, "node_modules"),
    path.join(source, "node_modules"),
  );
  const { code, stderr } = await run(
    "npm",
    ["pack", "--pack-destination", destination],
    { cwd: source, env: await npmEnv(scratch), timeout: INSTALL_TIMEOUT_MS },
  );
  const [file] = readdirSync(destination);
  if (code !== 0 || file === undefined)
    throw new Error(`npm pack failed: ${stderr.slice(-500)}`);
  return path.join(destination, file);
}

/** A copy of the package without `file`. */
async function packWithout(tarball, file, directory) {
  await mkdir(directory, { recursive: true });
  execFileSync("tar", ["-xzf", tarball, "-C", directory]);
  // A package that already lacks the file fails its own check instead.
  await rm(path.join(directory, "package", file), { force: true });
  const broken = path.join(directory, "broken.tgz");
  execFileSync("tar", ["-czf", broken, "-C", directory, "package"]);
  return broken;
}

/** The path of a package's metadata, or of one of its tarballs. */
const PACKAGE_ROUTE =
  /^\/((?:@[\w-][\w.-]*\/)?[\w-][\w.-]*)(?:\/-\/([\w-][\w.-]*\.tgz))?$/;

/**
 * A local npm registry that offers `tarball` as the only version of the
 * plugin and answers for every other package with npm's own metadata.
 */
async function startRegistry(tarball) {
  const manifest = readManifest(tarball);
  const content = readFileSync(tarball);
  const digest = (algorithm, encoding) =>
    createHash(algorithm).update(content).digest(encoding);
  const answer = async (request, response) => {
    const send = (status, type, body) => {
      response.writeHead(status, { "content-type": type });
      response.end(body);
    };
    const route = decodeURIComponent(
      new URL(request.url ?? "/", `http://${LOOPBACK}`).pathname,
    );
    if (route === `/${PLUGIN}.tgz`)
      return send(200, "application/octet-stream", content);
    const [, name, file] = PACKAGE_ROUTE.exec(route) ?? [];
    // npm never answers for the plugin with a published version.
    if (name === undefined || (name === PLUGIN && file !== undefined))
      return send(404, "application/json", "{}");
    if (name !== PLUGIN) {
      const parts = [
        ...name.split("/"),
        ...(file === undefined ? [] : ["-", file]),
      ];
      const upstream = await fetch(
        `${NPM_REGISTRY}/${parts.map(encodeURIComponent).join("/")}`,
      );
      return send(
        upstream.status,
        file === undefined ? "application/json" : "application/octet-stream",
        Buffer.from(await upstream.arrayBuffer()),
      );
    }
    const { version } = manifest;
    send(
      200,
      "application/json",
      JSON.stringify({
        name: PLUGIN,
        "dist-tags": { latest: version },
        versions: {
          [version]: {
            ...manifest,
            dist: {
              tarball: `http://${request.headers.host}/${PLUGIN}.tgz`,
              shasum: digest("sha1", "hex"),
              integrity: `sha512-${digest("sha512", "base64")}`,
            },
          },
        },
      }),
    );
  };
  const server = http.createServer((request, response) => {
    answer(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
  });
  await listening(server.listen(0, LOOPBACK));
  return server;
}

function listening(server) {
  return new Promise((resolve, reject) => {
    if (server.listening) return resolve();
    server.once("listening", resolve);
    server.once("error", reject);
  });
}

const urlOf = (server) => `http://${LOOPBACK}:${server.address().port}`;

// ── OpenCode ────────────────────────────────────────────────────────────

/** An exact version. It becomes part of a folder name, so it holds no `/`. */
const HOST_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

async function resolveHostVersion(name) {
  let version = name;
  if (name === "oldest") version = OLDEST_HOST;
  if (name === "newest") {
    const response = await fetch(`${NPM_REGISTRY}/@opencode/cli/latest`);
    if (!response.ok)
      throw new Error(`npm answered ${response.status} for @opencode/cli`);
    ({ version } = await response.json());
  }
  if (!HOST_VERSION.test(version))
    throw new Error(`"${version}" is not an OpenCode version\n${USAGE}`);
  return version;
}

/** The folders a process gets in place of the user's own. */
async function isolatedFolders(root) {
  const env = {
    HOME: path.join(root, "home"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "state"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    TMPDIR: path.join(root, "tmp"),
  };
  for (const directory of Object.values(env))
    await mkdir(directory, { recursive: true, mode: 0o700 });
  return env;
}

/** The environment of an npm process: its own folders and this PATH. */
async function npmEnv(scratch) {
  return {
    ...(await isolatedFolders(path.join(scratch, "npm"))),
    PATH: process.env.PATH,
  };
}

/** Install OpenCode into the scratch folder and return its executable. */
async function installHost(scratch, version) {
  const directory = path.join(scratch, `opencode-${version}`);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "package.json"), '{"private":true}\n');
  const { code, stderr } = await run(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `--registry=${NPM_REGISTRY}`,
      `@opencode/cli@${version}`,
    ],
    {
      cwd: directory,
      env: await npmEnv(scratch),
      timeout: INSTALL_TIMEOUT_MS,
    },
  );
  const binary = path.join(
    directory,
    `node_modules/@opencode/cli-${process.platform}-${process.arch}/bin/opencode`,
  );
  if (code !== 0 || !existsSync(binary))
    throw new Error(
      `cannot install OpenCode ${version}: ${stderr.slice(-500)}`,
    );
  return binary;
}

/**
 * One OpenCode with folders of its own whose configuration names the plugin
 * and an Actualyze entry on the mock, the shape the README describes.
 */
async function createHost(binary, root, { registryURL, mockURL }) {
  assertRunning();
  const folders = await isolatedFolders(root);
  const project = path.join(folders.HOME, "project");
  const config = path.join(folders.XDG_CONFIG_HOME, "opencode");
  await mkdir(project);
  await mkdir(config);
  await writeFile(
    path.join(folders.HOME, ".npmrc"),
    `registry=${registryURL}/\n`,
  );
  await writeFile(
    path.join(config, "opencode.json"),
    JSON.stringify({
      plugins: [PLUGIN],
      providers: {
        actualyze: {
          settings: {
            baseURL: `${mockURL}/openai/v1`,
            apiKey: mockKey("ok"),
            probe: "actualyze",
          },
        },
      },
    }),
  );
  const env = {
    ...folders,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    SHELL: "/bin/sh",
    LANG: "en_US.UTF-8",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    // OpenCode reads opencode.json in every parent of the project otherwise,
    // and the temp directory may lie inside another project.
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  };
  const logFile = path.join(folders.XDG_DATA_HOME, "opencode/log/opencode.log");
  return {
    log: () =>
      existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n") : [],
    command: (...args) =>
      run(binary, [...args, "--standalone"], {
        cwd: project,
        env: { ...env, TERM: "dumb" },
        timeout: RUN_TIMEOUT_MS,
      }),
    /** Open the TUI, pass the session to `use` and end it again. */
    async withTui(use) {
      assertRunning();
      const launch = openTerminal(path.join(root, "tui.pid"), {
        env: { ...env, TERM: "xterm-256color", COLORTERM: "truecolor" },
        command: [binary, "--standalone", project],
        cwd: project,
      });
      launches.add(launch);
      const { session, pid } = await launch.finally(() =>
        launches.delete(launch),
      );
      try {
        assertRunning();
        return await use(session);
      } finally {
        if (!(await endGroup(pid)))
          check("OpenCode ends when it is stopped", false, `process ${pid}`);
        session.close();
      }
    },
  };
}

/**
 * Run `command` in a terminal with exactly the environment `env` and record
 * its process group. A shell writes its process ID, which leads the group, to
 * `pidFile` and then becomes the command.
 */
async function openTerminal(pidFile, { env, command, cwd }) {
  const session = await launchTerminal({
    command: "/bin/sh",
    args: [
      "-c",
      'echo $$ > "$0"; exec /usr/bin/env -i "$@"',
      pidFile,
      ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
      ...command,
    ],
    cols: 120,
    rows: 36,
    cwd,
    waitForData: false,
  });
  let pid;
  try {
    pid = await until(
      async () => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")),
      10_000,
    );
  } finally {
    if (pid) groups.add(pid);
    else session.close();
  }
  if (!pid) throw new Error("the terminal did not start");
  return { session, pid };
}

// ── What OpenCode shows ─────────────────────────────────────────────────

/** The version of the copy whose dist/server.js OpenCode logged as loading. */
function loggedServerVersion(log) {
  for (const line of log.toReversed()) {
    const entry =
      /loading plugin.*entrypoint=(file:\S+)\/dist\/server\.js/.exec(line);
    if (!entry) continue;
    const manifest = path.join(fileURLToPath(entry[1]), "package.json");
    return JSON.parse(readFileSync(manifest, "utf8")).version;
  }
  return undefined;
}

/** The plugin's rows in OpenCode's /plugins dialog, once it reports a state. */
async function pluginRows(session, version) {
  let rows = [];
  await until(async () => {
    assertRunning();
    await session.type("/plugins");
    await session.waitForText(/\/plugins\s+Plugins/, { timeout: 15_000 });
    await session.press("enter");
    await sleep(1_000);
    rows = (await session.text())
      .split("\n")
      .filter((line) => line.includes(PLUGIN))
      .map((line) =>
        line
          .replace(/[^\w.@ -]/g, "")
          .replace(/\s+/g, " ")
          .trim(),
      );
    await session.press("esc");
    await sleep(500);
    return rows.some((row) => row.includes(version) || /failed/.test(row));
  }, LOAD_TIMEOUT_MS);
  return rows;
}

/**
 * Whether /actualyze is a command and its dialog lists the mock's models.
 * The command's row shows its description, and only the dialog writes
 * "Catalog accessible", so typed text or a model name elsewhere on the
 * screen does not count.
 */
async function actualyzeWorks(session) {
  await session.type("/actualyze");
  const offered = await until(
    async () => /\/actualyze[ \t]+[A-Z]/.test(await session.text()),
    COMMAND_TIMEOUT_MS,
  );
  if (!offered) return false;
  await session.press("enter");
  return until(async () => {
    assertRunning();
    const text = await session.text();
    return text.includes("Catalog accessible") && text.includes(MODEL_NAME);
  }, LOAD_TIMEOUT_MS);
}

/** Start the TUI with the package and report which halves OpenCode loaded. */
async function inspect(host, version) {
  return host.withTui(async (session) => {
    await session.waitForText(/ctrl\+p/i, { timeout: READY_TIMEOUT_MS });
    const rows = await pluginRows(session, version);
    const tui = await actualyzeWorks(session);
    const log = host.log();
    const problems = log
      .filter((line) => LOG_PROBLEM.test(line) && line.includes(PLUGIN))
      .map((line) => line.replace(/^.*?(?:message|msg)=/, "").slice(0, 300));
    const loggedVersion = loggedServerVersion(log);
    return {
      rows,
      problems,
      loggedVersion,
      server:
        loggedVersion === version &&
        problems.length === 0 &&
        rows.some((row) => row.split(" ").at(-1) === version) &&
        !rows.some((row) => /failed/.test(row)),
      tui,
    };
  });
}

const describe = ({ rows, problems, loggedVersion }) =>
  [
    `listed as ${rows.length > 0 ? rows.join(", ") : "nothing"}`,
    `logged version ${loggedVersion ?? "none"}`,
    ...problems,
  ].join("; ");

// ── The test ────────────────────────────────────────────────────────────

async function testHost(version, { scratch, tarball, broken, mockURL }) {
  const binary = await installHost(scratch, version);
  const expected = readManifest(tarball).version;
  const withPackage = async (name, file, use) => {
    const registry = await startRegistry(file);
    try {
      const root = path.join(scratch, `run-${version}-${name}`);
      return await use(
        await createHost(binary, root, {
          registryURL: urlOf(registry),
          mockURL,
        }),
      );
    } finally {
      registry.closeAllConnections();
      registry.close();
    }
  };

  console.log(`== ${PLUGIN} ${expected} in OpenCode ${version}`);
  await withPackage("package", tarball, async (host) => {
    const seen = await inspect(host, expected);
    check(`server half loaded at ${expected}`, seen.server, describe(seen));
    check("TUI half loaded: /actualyze lists the models", seen.tui);
    // The mock answers every prompt with "pong", which this one does not hold.
    const answer = await host.command("run", "--model", MODEL, "Say hi");
    check(
      "a one-shot prompt is answered",
      answer.code === 0 && answer.stdout.includes("pong"),
      `exit ${answer.code}${answer.code === 0 ? "" : `, ${answer.stderr.trim().slice(-300)}`}`,
    );
  });

  await withPackage("no-server", broken.server, async (host) => {
    const seen = await inspect(host, expected);
    // The missing file has to be the reason, not a package that never
    // reached OpenCode.
    check(
      "a package without dist/server.js is reported as not loaded",
      !seen.server &&
        seen.rows.some((row) => /failed/.test(row)) &&
        seen.problems.some((line) => /entrypoint not found/i.test(line)),
      describe(seen),
    );
  });
  await withPackage("no-tui", broken.tui, async (host) => {
    const seen = await inspect(host, expected);
    check(
      "a package without dist/tui.js is reported as not loaded",
      seen.server && !seen.tui,
      `server half ${seen.server ? "loaded" : "not loaded"}, TUI half ${seen.tui ? "loaded" : "not loaded"}`,
    );
  });
}

const USAGE =
  "usage: node scripts/load-test.mjs [--tarball <file>] [--host <version>|oldest|newest]... [--keep]";

function parseArgs(argv) {
  const options = { hosts: [], tarball: undefined, keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i + 1];
    if (argv[i] === "--keep") options.keep = true;
    else if (argv[i] === "--host" && value) options.hosts.push(argv[(i += 1)]);
    else if (argv[i] === "--tarball" && value)
      options.tarball = path.resolve(argv[(i += 1)]);
    else throw new Error(USAGE);
  }
  if (options.hosts.length === 0) options.hosts = ["oldest", "newest"];
  return options;
}

/** What the cleanup still has to do, run once whichever way the test ends. */
let cleanup = async () => {};
/** The test itself, which stops at its next step once `stopping` is set. */
let test = Promise.resolve();
let cleaned;
function finish() {
  stopping = true;
  cleaned ??= (async () => {
    await Promise.allSettled(launches);
    await Promise.all([...groups].map(endGroup));
    // Let a step that writes to the folder finish before it is deleted. One
    // that only waits for the ended terminal writes nothing.
    await Promise.race([test.catch(() => {}), sleep(5_000)]);
    await cleanup();
  })();
  return cleaned;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (process.platform !== "darwin" && process.platform !== "linux")
    throw new Error("the load test runs on macOS and Linux only");
  const scratch = realpathSync(
    await mkdtemp(path.join(os.tmpdir(), "opencode-actualyze-load-")),
  );
  const mockServer = mock(0);
  cleanup = async () => {
    mockServer.closeAllConnections();
    mockServer.close();
    if (options.keep) console.log(`kept ${scratch}`);
    else await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  };
  test = testPackage(options, scratch, mockServer);
  try {
    await test;
  } finally {
    await finish();
  }
  console.log(failures === 0 ? "load test passed" : `${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
}

async function testPackage(options, scratch, mockServer) {
  await listening(mockServer);
  const built = path.join(scratch, "package");
  await mkdir(built);
  let tarball = path.join(built, "package.tgz");
  if (options.tarball) await cp(options.tarball, tarball);
  else tarball = await pack(scratch, built);
  const broken = {
    server: await packWithout(
      tarball,
      "dist/server.js",
      path.join(scratch, "no-server"),
    ),
    tui: await packWithout(
      tarball,
      "dist/tui.js",
      path.join(scratch, "no-tui"),
    ),
  };
  for (const name of options.hosts)
    await testHost(await resolveHostVersion(name), {
      scratch,
      tarball,
      broken,
      mockURL: urlOf(mockServer),
    });
}

// The last resort for a way out that skips `finish`.
process.on("exit", () => {
  for (const pid of groups) killGroup(pid);
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => {
    console.log(`stopping after ${signal}`);
    void finish().finally(() => process.exit(1));
  });

try {
  await main();
} catch (error) {
  console.log(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
