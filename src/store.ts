/**
 * Discovery store shared by every plugin instance in the process.
 *
 * The host evaluates the plugin module once per location, so module-level
 * state is not shared; the store lives on `globalThis` under a versioned
 * `Symbol.for` key. Entries and their jobs are keyed by the full sync
 * fingerprint of a target (provider ID, normalized base URL, probe
 * selection, API key fingerprint, header fingerprint) plus, unless the
 * instance resolved the target to its `settings.apiKey`, the fingerprint of
 * the credential it resolved (see {@link credentialKeys}). Two locations
 * share work only when they would discover the same thing.
 *
 * A job belongs to the store, not to the instance that started it. It is
 * aborted when its last subscriber leaves. Every entry carries a
 * generation, and a job's result is accepted only while its generation is
 * still current. Invalidation bumps the generation and aborts the job; it
 * is a defensive path, because a store key already encodes the one
 * credential fingerprint its jobs and bindings may carry.
 */
import { createHash, scryptSync } from "node:crypto";
import type { ModelListAttempt, ProviderFailure } from "./catalog-evidence";
import type { DiscoveryResult, ProviderInventory } from "./discover";

/**
 * The version changes whenever the store's entry shape or semantics change,
 * so a store that an older build of the plugin left on `globalThis` in the
 * same process is never reused with its closures.
 */
export const STORE_SYMBOL = Symbol.for("opencode-actualyze/discovery-store/v2");

/** Minimum time between discovery starts for one target. */
export const MIN_REFRESH_INTERVAL_MS = 60_000;

/** Credential that produced a binding: none, `settings.apiKey`, or an integration connection hash. */
export type CredentialFingerprint =
  "none" | "settings" | `integration:${string}`;

/** Immutable result of a successful discovery for one target. */
export interface Binding {
  readonly key: string;
  readonly endpointKey: string;
  readonly providerID: string;
  readonly credential: CredentialFingerprint;
  readonly inventory: ProviderInventory;
}

/** Failure of the latest attempt; the last good binding stays. */
export interface EntryFailure extends ProviderFailure {
  readonly modelListAttempt: ModelListAttempt;
}

/**
 * What changed on an entry: a job started (`started`, sent to every
 * subscriber, including the one that started it), a job settled with a
 * binding or a failure, or the entry was invalidated.
 */
export type StoreUpdate = "started" | "binding" | "failure" | "invalidated";

export interface Subscriber {
  onUpdate(key: string, update: StoreUpdate): void;
  /** Persist a new binding; called on one subscriber per completed job. */
  persist(binding: Binding): Promise<void>;
}

export type StartResult = "started" | "joined" | "throttled";

export interface StartRequest {
  readonly credential: CredentialFingerprint;
  readonly endpointKey: string;
  readonly providerID: string;
  readonly timeoutMs: number;
  readonly run: (signal: AbortSignal) => Promise<DiscoveryResult>;
}

interface Job {
  readonly generation: number;
  readonly credential: CredentialFingerprint;
  readonly controller: AbortController;
  readonly promise: Promise<void>;
}

interface Entry {
  readonly key: string;
  generation: number;
  binding: Binding | undefined;
  /** Persisted binding whose integration credential is not yet confirmed. */
  unverified: Binding | undefined;
  failure: EntryFailure | undefined;
  job: Job | undefined;
  lastStartedAt: number | undefined;
  /** Epoch milliseconds before which no job starts, from a server retry hint. */
  retryAt: number | undefined;
  readonly subscribers: Set<Subscriber>;
}

export interface EntryState {
  readonly generation: number;
  readonly binding: Binding | undefined;
  readonly failure: EntryFailure | undefined;
  readonly running: boolean;
  readonly lastStartedAt: number | undefined;
  readonly retryAt: number | undefined;
}

export interface DiscoveryStore {
  /** The servable binding for a key, if any. */
  served(key: string): Binding | undefined;
  state(key: string): EntryState | undefined;
  subscribe(key: string, subscriber: Subscriber): void;
  unsubscribe(key: string, subscriber: Subscriber): void;
  /**
   * Add a persisted binding to an entry that has none. Bindings that depend
   * on an integration credential stay unverified until {@link verify}. The
   * refresher calls it with the credential the host resolved, and startup
   * discovery with the environment credential it derives from the key.
   */
  seed(binding: Binding): void;
  /** Promote an unverified binding when the credential matches; drop it otherwise. */
  verify(key: string, credential: CredentialFingerprint): boolean;
  /**
   * Bump the generation, clear the binding, abort the job, and notify
   * subscribers. Defensive: a store key maps to one credential fingerprint,
   * so the refresher never needs to invalidate an entry.
   */
  invalidate(key: string): void;
  /**
   * Start discovery, or join the in-flight job for the same credential.
   * Starts are throttled to one per {@link MIN_REFRESH_INTERVAL_MS} per key,
   * and none starts before the entry's `retryAt`, which the latest failure
   * set from the server's retry hint and a success clears. Both are per
   * key, so per credential. Invalidation resets both. A request whose
   * credential differs from the in-flight job's invalidates the entry
   * first; that is a defensive path, since a store key maps to one
   * credential fingerprint.
   */
  start(key: string, request: StartRequest): StartResult;
  /** Resolves when the key's in-flight job settles. */
  settled(key: string): Promise<void>;
}

function sha256(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(`${part.length}:${part}`);
  return hash.digest("hex");
}

/**
 * The scrypt cost of a secret fingerprint is 16 MiB and tens of
 * milliseconds per value. That makes testing guesses against a stored
 * fingerprint of a short or guessable key expensive.
 */
const SCRYPT_OPTIONS = { N: 2 ** 14, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const FINGERPRINT_CACHE_LIMIT = 256;
const FINGERPRINTER_SYMBOL = Symbol.for(
  "opencode-actualyze/secret-fingerprinter/v1",
);

/** What a fingerprint covers. Each kind derives with its own salt. */
export type FingerprintKind = "settings" | "headers" | "connection";

type Fingerprinter = (kind: FingerprintKind, value: string) => string;
type FingerprinterHolder = { [FINGERPRINTER_SYMBOL]?: Fingerprinter };

/**
 * A scrypt derivation with a cache of the most recently used results. The
 * cache is private to the returned function. Once it is full, the least
 * recently used result is dropped first.
 */
function createFingerprinter(): Fingerprinter {
  const cache = new Map<string, string>();
  return (kind, value) => {
    const cacheKey = `${kind}\n${value}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) {
      cache.delete(cacheKey);
      cache.set(cacheKey, cached);
      return cached;
    }
    const derived = scryptSync(
      value,
      `opencode-actualyze:${kind}`,
      32,
      SCRYPT_OPTIONS,
    ).toString("hex");
    if (cache.size >= FINGERPRINT_CACHE_LIMIT) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(cacheKey, derived);
    return derived;
  };
}

/**
 * Fingerprint of a secret value, derived with scrypt and never reversible
 * to the value. It is deterministic, because stored bindings are found
 * again by it after a restart. Results are cached, because the model
 * transform computes it synchronously. The derivation is shared on
 * `globalThis` like the discovery store, so every location in the process
 * uses one cache and a secret is derived again only after it has left it.
 */
export function fingerprint(kind: FingerprintKind, value: string): string {
  const holder = globalThis as FingerprinterHolder;
  holder[FINGERPRINTER_SYMBOL] ??= createFingerprinter();
  return holder[FINGERPRINTER_SYMBOL](kind, value);
}

export interface TargetIdentity {
  readonly providerID: string;
  /** Normalized base URL. */
  readonly baseURL: string;
  /** Canonical probe selection (`auto`, a registry key, or the raw value). */
  readonly probe: string | undefined;
  readonly apiKey: string | undefined;
  readonly headers: Readonly<Record<string, string>> | undefined;
}

export interface TargetKeys {
  /** Full sync fingerprint: endpoint identity plus probe selection. */
  readonly key: string;
  /** Endpoint identity without the probe selection. */
  readonly endpointKey: string;
}

function headersFingerprint(
  headers: Readonly<Record<string, string>> | undefined,
): string {
  if (!headers) return "";
  const entries = Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  if (entries.length === 0) return "";
  return fingerprint("headers", JSON.stringify(entries));
}

export function targetKeys(identity: TargetIdentity): TargetKeys {
  const endpointKey = sha256([
    "endpoint",
    identity.providerID,
    identity.baseURL,
    identity.apiKey === undefined
      ? ""
      : fingerprint("settings", identity.apiKey),
    headersFingerprint(identity.headers),
  ]);
  return {
    endpointKey,
    key: sha256(["target", endpointKey, identity.probe ?? ""]),
  };
}

/**
 * Store identity of a target once its credential is resolved. A
 * `settings.apiKey` is already part of the sync key, which is kept as is.
 * Any other credential (an integration connection, or none) depends on the
 * instance that resolved it, so its fingerprint is hashed with the sync key
 * into a separate key; locations with different credentials never share an
 * entry, and a target resolved to its integration never shares one with the
 * same target resolved to its `settings.apiKey`. The endpoint key stays the
 * sync endpoint identity, which the synchronous model transform can compute
 * and compare against the instance's active binding.
 */
export function credentialKeys(
  keys: TargetKeys,
  credential: CredentialFingerprint,
): TargetKeys {
  if (credential === "settings") return keys;
  return {
    endpointKey: keys.endpointKey,
    key: sha256(["credential", keys.key, credential]),
  };
}

export function createStore(now: () => number = Date.now): DiscoveryStore {
  const entries = new Map<string, Entry>();

  const entry = (key: string): Entry => {
    let current = entries.get(key);
    if (!current) {
      current = {
        key,
        generation: 0,
        binding: undefined,
        unverified: undefined,
        failure: undefined,
        job: undefined,
        lastStartedAt: undefined,
        retryAt: undefined,
        subscribers: new Set(),
      };
      entries.set(key, current);
    }
    return current;
  };

  const notify = (current: Entry, update: StoreUpdate): void => {
    for (const subscriber of [...current.subscribers]) {
      try {
        subscriber.onUpdate(current.key, update);
      } catch {
        // One subscriber's failure must not starve the others.
      }
    }
  };

  const abortJob = (current: Entry): void => {
    const job = current.job;
    current.job = undefined;
    job?.controller.abort();
  };

  const invalidate = (key: string): void => {
    const current = entries.get(key);
    if (!current) return;
    current.generation += 1;
    current.binding = undefined;
    current.unverified = undefined;
    current.failure = undefined;
    current.lastStartedAt = undefined;
    current.retryAt = undefined;
    abortJob(current);
    notify(current, "invalidated");
  };

  const finish = (
    current: Entry,
    job: Job,
    request: StartRequest,
    result: DiscoveryResult,
  ): void => {
    if (current.job !== job) return;
    current.job = undefined;
    if (current.generation !== job.generation || job.controller.signal.aborted)
      return;
    if (result.ok) {
      const binding: Binding = {
        key: current.key,
        endpointKey: request.endpointKey,
        providerID: request.providerID,
        credential: job.credential,
        inventory: result.inventory,
      };
      current.binding = binding;
      current.unverified = undefined;
      current.failure = undefined;
      current.retryAt = undefined;
      const [persister] = current.subscribers;
      if (persister) void persister.persist(binding).catch(() => {});
      notify(current, "binding");
      return;
    }
    const retryAt =
      typeof result.retryAt === "number" && Number.isFinite(result.retryAt)
        ? result.retryAt
        : undefined;
    const httpStatus =
      typeof result.httpStatus === "number" &&
      Number.isSafeInteger(result.httpStatus)
        ? result.httpStatus
        : undefined;
    current.retryAt = retryAt;
    current.failure = {
      kind: result.failure,
      at: new Date(now()).toISOString(),
      modelListAttempt: result.modelListAttempt,
      ...(httpStatus === undefined ? {} : { httpStatus }),
      ...(retryAt === undefined
        ? {}
        : { retryAt: new Date(retryAt).toISOString() }),
    };
    notify(current, "failure");
  };

  return {
    served: (key) => entries.get(key)?.binding,

    state: (key) => {
      const current = entries.get(key);
      if (!current) return undefined;
      return {
        generation: current.generation,
        binding: current.binding,
        failure: current.failure,
        running: current.job !== undefined,
        lastStartedAt: current.lastStartedAt,
        retryAt: current.retryAt,
      };
    },

    subscribe: (key, subscriber) => {
      entry(key).subscribers.add(subscriber);
    },

    unsubscribe: (key, subscriber) => {
      const current = entries.get(key);
      if (!current) return;
      current.subscribers.delete(subscriber);
      if (current.subscribers.size > 0 || !current.job) return;
      abortJob(current);
      // The aborted job produced nothing, so it must not throttle the next
      // instance that subscribes and starts discovery.
      current.lastStartedAt = undefined;
    },

    seed: (binding) => {
      const current = entry(binding.key);
      if (current.binding || current.unverified || current.job) return;
      if (binding.credential.startsWith("integration:"))
        current.unverified = binding;
      else current.binding = binding;
    },

    verify: (key, credential) => {
      const current = entries.get(key);
      const pending = current?.unverified;
      if (!current || !pending) return false;
      current.unverified = undefined;
      if (pending.credential !== credential || current.binding) return false;
      current.binding = pending;
      return true;
    },

    invalidate,

    start: (key, request) => {
      const current = entry(key);
      if (current.job) {
        if (current.job.credential === request.credential) return "joined";
        invalidate(key);
      } else if (
        (current.lastStartedAt !== undefined &&
          now() - current.lastStartedAt < MIN_REFRESH_INTERVAL_MS) ||
        (current.retryAt !== undefined && now() < current.retryAt)
      ) {
        return "throttled";
      }
      const controller = new AbortController();
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(request.timeoutMs),
      ]);
      current.lastStartedAt = now();
      const generation = current.generation;
      // Settlement can only run after this turn, when the job is assigned.
      const created: { job?: Job } = {};
      const promise = Promise.resolve()
        .then(() => request.run(signal))
        .then(
          (result) => {
            if (created.job) finish(current, created.job, request, result);
          },
          () => {
            if (created.job)
              finish(current, created.job, request, {
                ok: false,
                failure: "error",
                modelListAttempt: "error",
              });
          },
        );
      created.job = {
        generation,
        credential: request.credential,
        controller,
        promise,
      };
      current.job = created.job;
      notify(current, "started");
      return "started";
    },

    settled: (key) => entries.get(key)?.job?.promise ?? Promise.resolve(),
  };
}

type StoreHolder = { [STORE_SYMBOL]?: DiscoveryStore };

/** The process-wide store, created on first use. */
export function sharedStore(): DiscoveryStore {
  const holder = globalThis as StoreHolder;
  holder[STORE_SYMBOL] ??= createStore();
  return holder[STORE_SYMBOL];
}
