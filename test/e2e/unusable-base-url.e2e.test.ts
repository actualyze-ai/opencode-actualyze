/**
 * Embedded-host E2E for `ACTUALYZE_OPENAI_BASE_URL` while it holds no usable
 * address: neither discovery nor a chat may send the key anywhere. Each
 * scenario runs its own host with its own key.
 */
import http from "node:http";
import net from "node:net";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { OpenCode } from "@opencode/sdk";
import {
  validateCatalogPayload,
  type CatalogProviderRecord,
  type CredentialSource,
} from "../../src/catalog-evidence";
import { UNUSABLE_BASE_URL } from "../../src/constants";
import { ModelScoutRpc } from "../../src/rpc";
import plugin from "../../src/server";
import { STORE_SYMBOL } from "../../src/store";

const PRODUCTION_ORIGIN = "https://app.actualyze.ai";
const VARIABLE = "ACTUALYZE_OPENAI_BASE_URL";
const DISCOVERED = "claude-sonnet-4-6";
const DECLARED = "declared-model";
const REPLY = "mock reply";
const OPENAI_PACKAGE = "@opencode/ai/providers/openai";
const REFUSAL = `Cannot initialize actualyze/${DECLARED}: a full http(s) address in ${VARIABLE} is required to resolve the provider endpoint`;

interface Sent {
  readonly url: string;
  /** Every header and the body, to search for a key. */
  readonly content: string;
}

/** Every request the mock received, under the URL it was sent to. */
const received: Sent[] = [];
/** Every request to another origin; production's are answered by the mock. */
const elsewhere: Sent[] = [];
/** Hosts of sockets opened past `fetch` to anything but loopback; all refused. */
const outsideSockets: string[] = [];
/** Production answers 503 instead of the mock's model list. */
let productionDown = false;

let server: http.Server;
let mockURL: string;
let mockPort: number;

function completion(delta: Record<string, unknown>, finish: string | null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1_760_000_000,
    model: DECLARED,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

function startMock(): Promise<void> {
  server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => {
      const url = request.url ?? "";
      received.push({
        url: `${mockURL}${url}`,
        content: `${JSON.stringify(request.headers)}\n${body}`,
      });
      const send = (status: number, answer: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(answer));
      };
      const model = { id: DISCOVERED, object: "model", owned_by: "actualyze" };
      if (url === "/openai/v1/models")
        return send(200, { object: "list", data: [model] });
      if (url === `/openai/v1/models/${DISCOVERED}`) return send(200, model);
      if (url === "/openai/v1/chat/completions") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          completion({ role: "assistant", content: REPLY }, null) +
            completion({}, "stop") +
            "data: [DONE]\n\n",
        );
        return;
      }
      send(404, { error: { message: "not found" } });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      mockPort = (server.address() as net.AddressInfo).port;
      mockURL = `http://127.0.0.1:${mockPort}`;
      resolve();
    });
  });
}

let root: string;
const savedEnv = { ...process.env };
const realFetch = globalThis.fetch;
const sockets = net.Socket.prototype as unknown as {
  connect: (this: net.Socket, ...args: unknown[]) => net.Socket;
};
const realConnect = sockets.connect;

/** The host a socket is about to connect to; undefined for a local pipe. */
function socketHost(args: readonly unknown[]): string | undefined {
  // `net.connect` passes its already normalized arguments as one array.
  const [first, second] = Array.isArray(args[0])
    ? (args[0] as unknown[])
    : args;
  if (typeof first === "object" && first !== null) {
    const options = first as { path?: unknown; port?: unknown; host?: unknown };
    if (options.port === undefined && options.path !== undefined)
      return undefined;
    return typeof options.host === "string" ? options.host : "localhost";
  }
  if (typeof first === "string" && Number.isNaN(Number(first)))
    return undefined;
  return typeof second === "string" ? second : "localhost";
}

beforeAll(async () => {
  await startMock();
  root = await mkdtemp(
    path.join(os.tmpdir(), "opencode-actualyze-unusable-e2e-"),
  );
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("OPENCODE")) delete process.env[key];
  }
  delete process.env.ACTUALYZE_API_KEY;
  delete process.env[VARIABLE];
  process.env.HOME = path.join(root, "home");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.XDG_DATA_HOME = path.join(root, "data");
  process.env.XDG_CACHE_HOME = path.join(root, "cache");
  process.env.XDG_STATE_HOME = path.join(root, "state");
  process.env.OPENCODE_DISABLE_MODELS_FETCH = "1";
  process.env.OPENCODE_DISABLE_AUTOUPDATE = "1";
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === mockURL) return realFetch(request);
    elsewhere.push({
      url: request.url,
      content: `${JSON.stringify([...request.headers])}\n${await request.clone().text()}`,
    });
    if (url.origin !== PRODUCTION_ORIGIN)
      return new Response(null, { status: 599 });
    if (productionDown) return new Response(null, { status: 503 });
    return realFetch(
      new Request(`${mockURL}${url.pathname}${url.search}`, request),
    );
  };
  // A request that does not go through `fetch`, such as a WebSocket, must
  // not leave the machine either.
  sockets.connect = function (...args) {
    const host = socketHost(args);
    if (host === undefined || /^(127\.|localhost$|::1$)/.test(host))
      return realConnect.apply(this, args);
    outsideSockets.push(host);
    this.destroy(new Error(`blocked by the test: ${host}`));
    return this;
  };
  // Without a working guard, "no outside sockets" would prove nothing.
  await expect(realFetch("http://guard.invalid/")).rejects.toThrow();
  expect(outsideSockets.splice(0)).toEqual(["guard.invalid"]);
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  sockets.connect = realConnect;
  process.env = savedEnv;
  server?.closeAllConnections();
  await new Promise((resolve) => server?.close(resolve));
  if (root) await rm(root, { recursive: true, force: true });
});

interface Running {
  readonly host: OpenCode.Interface;
  readonly location: { directory: string };
}

let running: Running | undefined;

async function stop(): Promise<void> {
  await running?.host.close();
  running = undefined;
  delete (globalThis as Record<symbol, unknown>)[STORE_SYMBOL];
}

async function start(input: {
  variable?: string;
  key?: string;
  actualyze?: Record<string, unknown>;
}): Promise<Running> {
  await stop();
  if (input.variable === undefined) delete process.env[VARIABLE];
  else process.env[VARIABLE] = input.variable;
  if (input.key === undefined) delete process.env.ACTUALYZE_API_KEY;
  else process.env.ACTUALYZE_API_KEY = input.key;
  const directory = path.join(root, "project");
  await mkdir(directory, { recursive: true });
  const { OpenCode } = await import("@opencode/sdk");
  const host = await OpenCode.create({
    plugins: [plugin],
    models: { fetch: false },
    fs: { filewatcher: false },
    // The default database is in memory and would forget stored inventories.
    database: { path: path.join(root, "opencode.db") },
    config: {
      project: false,
      content: JSON.stringify({
        providers: input.actualyze ? { actualyze: input.actualyze } : {},
      }),
    },
  });
  running = { host, location: { directory } };
  return running;
}

afterEach(async () => {
  for (const credential of (await running?.host.credential.list()) ?? [])
    await running?.host.credential.remove({ credentialID: credential.id });
  await stop();
  delete process.env[VARIABLE];
  delete process.env.ACTUALYZE_API_KEY;
});

async function eventually<T>(
  read: () => Promise<T | undefined>,
  timeoutMs = 20_000,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return undefined;
}

const provider = ({ host, location }: Running) =>
  eventually(async () =>
    (await host.provider.list({ location })).data.find(
      (entry) => entry.id === "actualyze",
    ),
  );

const listedModels = async ({ host, location }: Running) =>
  (await host.model.list({ location })).data
    .filter((entry) => entry.providerID === "actualyze")
    .map((entry) => entry.id);

/** Scout's `actualyze` record once discovery has a result for the key from `source`. */
const settledRecord = (
  { host, location }: Running,
  source: CredentialSource = "connection",
) =>
  eventually(async (): Promise<CatalogProviderRecord | undefined> => {
    const output: unknown = await host
      .rpc(ModelScoutRpc)
      .catalog({}, { location })
      // Until scout's setup has run, the host answers `rpc.unavailable`.
      .catch(() => undefined);
    const record = validateCatalogPayload(output)?.providers.find(
      (entry) => entry.id === "actualyze",
    );
    return record &&
      record.credentialSource === source &&
      !record.discovering &&
      record.resultEpoch === record.credentialEpoch
      ? record
      : undefined;
  });

const DECLARED_MODELS = { [DECLARED]: { name: "Declared" } };

async function chat({ host, location }: Running) {
  await eventually(async () =>
    (await listedModels({ host, location })).includes(DECLARED)
      ? true
      : undefined,
  );
  const session = await host.sessions.create({
    location,
    model: { providerID: "actualyze", id: DECLARED },
  });
  await host.sessions.prompt({ sessionID: session.id, text: "Say hello." });
  await host.experimental.session.wait({ sessionID: session.id });
  const { data } = await host.message.list({ sessionID: session.id });
  const idle = data.find((message) => message.type === "idle");
  return {
    outcome: idle?.outcome,
    error: idle?.error?.message,
    reply: JSON.stringify(data).includes(REPLY),
  };
}

const urlsHolding = (list: readonly Sent[], key: string) =>
  list
    .filter((sent) => `${sent.url}\n${sent.content}`.includes(key))
    .map((sent) => sent.url);

/** `key` left the process in no request, and nothing at all went to production. */
async function expectNothingSent(key: string): Promise<void> {
  // Time for a request that a failed step might still start, such as the
  // one for a session's title.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(urlsHolding(received, key)).toEqual([]);
  expect(urlsHolding(elsewhere, key)).toEqual([]);
  expect(elsewhere.filter(toProduction)).toEqual([]);
  expect(outsideSockets).toEqual([]);
}

const toProduction = (sent: Sent) =>
  URL.parse(sent.url)?.origin === PRODUCTION_ORIGIN;

/** The mock's address without its scheme, as a member might type it. */
const withoutScheme = () => `127.0.0.1:${mockPort}/openai/v1`;

afterEach(() => {
  elsewhere.length = 0;
});

describe("discovery with an unusable ACTUALYZE_OPENAI_BASE_URL", () => {
  it.each([
    ["an address without a scheme", withoutScheme],
    [
      "a placeholder for a variable that is set",
      () => {
        process.env.UNUSABLE_E2E_ORIGIN = mockURL;
        return "${UNUSABLE_E2E_ORIGIN}/openai/v1";
      },
    ],
  ])(
    "lists the provider, fails as unreachable and sends nothing for %s",
    async (label, variable) => {
      const key = `unusable-discovery-${label.length}-key`;
      try {
        const run = await start({ variable: variable(), key });
        expect(await settledRecord(run)).toMatchObject({
          failure: { kind: "unreachable" },
          lastGoodAt: null,
          models: [],
        });
        expect(await provider(run)).toMatchObject({
          name: "Actualyze",
          settings: { baseURL: UNUSABLE_BASE_URL, probe: "actualyze" },
        });
        expect(await listedModels(run)).toEqual([]);
        await expectNothingSent(key);
      } finally {
        delete process.env.UNUSABLE_E2E_ORIGIN;
      }
    },
  );

  it("does not serve an inventory stored earlier for production", async () => {
    const key = "unusable-stored-inventory-key";
    const first = await start({ key });
    expect((await settledRecord(first))?.failure).toBeNull();
    expect(await listedModels(first)).toEqual([DISCOVERED]);
    expect(urlsHolding(elsewhere, key)).toContain(
      `${PRODUCTION_ORIGIN}/openai/v1/models`,
    );
    elsewhere.length = 0;
    received.length = 0;

    const second = await start({ key, variable: withoutScheme() });
    expect(await settledRecord(second)).toMatchObject({
      failure: { kind: "unreachable" },
      lastGoodAt: null,
      models: [],
    });
    expect(await listedModels(second)).toEqual([]);
    await expectNothingSent(key);

    // The inventory was there to serve: production's own address still gets it.
    productionDown = true;
    try {
      const third = await start({ key });
      expect(
        await eventually(async () =>
          (await listedModels(third)).includes(DISCOVERED) ? true : undefined,
        ),
      ).toBe(true);
    } finally {
      productionDown = false;
    }
  });
});

describe("a chat with an unusable ACTUALYZE_OPENAI_BASE_URL", () => {
  it.each<[string, CredentialSource]>([
    ["ACTUALYZE_API_KEY", "connection"],
    ["settings.apiKey", "settings"],
  ])(
    "is refused before any request, without the variable's value, with the key from %s",
    async (_label, source) => {
      const key = `unusable-chat-${source}-key`;
      const run = await start({
        variable: `alice:hunter2@${withoutScheme()}`,
        ...(source === "connection" ? { key } : {}),
        actualyze: {
          models: DECLARED_MODELS,
          ...(source === "settings" ? { settings: { apiKey: key } } : {}),
        },
      });
      const record = await settledRecord(run, source);
      expect(record?.failure?.kind).toBe("unreachable");
      expect(await chat(run)).toEqual({
        outcome: "failed",
        error: REFUSAL,
        reply: false,
      });
      expect(JSON.stringify([record, await provider(run)])).not.toMatch(
        /alice|hunter2/,
      );
      await expectNothingSent(key);
    },
  );

  it("is refused when config names OpenAI's own package without a baseURL", async () => {
    const key = "unusable-openai-package-key";
    const run = await start({
      variable: withoutScheme(),
      key,
      actualyze: { package: OPENAI_PACKAGE, models: DECLARED_MODELS },
    });
    expect((await settledRecord(run))?.failure?.kind).toBe("unreachable");
    expect(await chat(run)).toMatchObject({
      outcome: "failed",
      error: REFUSAL,
    });
    await expectNothingSent(key);
  });
});

describe("a key connected while ACTUALYZE_OPENAI_BASE_URL is unusable", () => {
  it("is stored and sent nowhere, by discovery or a chat", async () => {
    const key = "unusable-connected-key";
    const run = await start({
      variable: withoutScheme(),
      actualyze: { models: DECLARED_MODELS },
    });
    expect((await settledRecord(run, "none"))?.failure?.kind).toBe(
      "unreachable",
    );
    await run.host.integration.connect.key({
      integrationID: "actualyze",
      key,
      location: run.location,
    });
    expect(
      (await run.host.credential.list()).map((entry) => entry.integrationID),
    ).toEqual(["actualyze"]);
    expect((await settledRecord(run))?.failure?.kind).toBe("unreachable");
    expect(await chat(run)).toMatchObject({
      outcome: "failed",
      error: REFUSAL,
    });
    await expectNothingSent(key);
  });
});

describe("a usable address", () => {
  it.each([
    [
      "ACTUALYZE_OPENAI_BASE_URL",
      () => ({ variable: `${mockURL}/openai/v1`, settings: {} }),
    ],
    [
      "settings.baseURL over an unusable ACTUALYZE_OPENAI_BASE_URL",
      () => ({
        variable: "not a url",
        settings: { baseURL: `${mockURL}/openai/v1` },
      }),
    ],
  ])(
    "from %s gets the key, for discovery and for a chat",
    async (label, input) => {
      const key = `usable-${label.length}-key`;
      const { variable, settings } = input();
      const run = await start({
        variable,
        key,
        actualyze: { settings, models: DECLARED_MODELS },
      });
      expect((await settledRecord(run))?.failure).toBeNull();
      expect(await provider(run)).toMatchObject({
        settings: { baseURL: `${mockURL}/openai/v1`, probe: "actualyze" },
      });
      expect(await listedModels(run)).toContain(DISCOVERED);
      expect(await chat(run)).toEqual({
        outcome: "succeeded",
        error: undefined,
        reply: true,
      });
      const sent = urlsHolding(received, key);
      expect(sent).toContain(`${mockURL}/openai/v1/models`);
      expect(sent).toContain(`${mockURL}/openai/v1/chat/completions`);
      expect(urlsHolding(elsewhere, key)).toEqual([]);
      expect(elsewhere.filter(toProduction)).toEqual([]);
      expect(outsideSockets).toEqual([]);
    },
  );

  it("gets the key from OpenAI's own package too", async () => {
    const key = "usable-openai-package-key";
    const run = await start({
      variable: `${mockURL}/openai/v1`,
      key,
      actualyze: { package: OPENAI_PACKAGE, models: DECLARED_MODELS },
    });
    // The mock has no Responses API, so only the request counts here.
    await chat(run);
    expect(urlsHolding(received, key)).toContain(
      `${mockURL}/openai/v1/responses`,
    );
    expect(urlsHolding(elsewhere, key)).toEqual([]);
    expect(outsideSockets).toEqual([]);
  });
});
