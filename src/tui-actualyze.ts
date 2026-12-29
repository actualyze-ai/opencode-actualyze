import type {
  CatalogPayload,
  CatalogProviderRecord,
  CredentialSource,
  ProviderFailureKind,
} from "./catalog-evidence";
import { actualyzeBaseURL, normalizeEndpointURL } from "./actualyze";
import {
  shownAddress,
  UNUSABLE_IN_TERMINAL,
  type AddressIssue,
  type AddressPlaceholders,
} from "./base-url";
import {
  ACTUALYZE_BASE_URL,
  ACTUALYZE_INTEGRATION_ID,
  ACTUALYZE_LINK_PATHS,
  ACTUALYZE_PROBE_ID,
  ACTUALYZE_PROVIDER_ID,
  UNUSABLE_BASE_URL,
} from "./constants";

// ── Provider ────────────────────────────────────────────────────────────

/** The fields of a listed provider that choosing the dialog's provider reads. */
export interface ListedProvider {
  readonly id: string;
  readonly settings?: unknown;
}

function probeOf(provider: ListedProvider): unknown {
  const settings = provider.settings;
  return typeof settings === "object" && settings !== null
    ? (settings as Record<string, unknown>).probe
    : undefined;
}

/**
 * The provider `/actualyze` shows: `actualyze` when OpenCode lists it, else
 * the only listed provider whose `settings.probe` is `actualyze`, else
 * `actualyze`. A run that Actualyze Desktop or Atlas starts puts its models
 * on a provider of its own and keeps OpenCode off every other one, so
 * `actualyze` is not listed there. `actualyze` is also not listed while it
 * has no key, and with no other such provider the dialog still shows it.
 */
export function actualyzeProviderID(
  providers: readonly ListedProvider[] | undefined,
): string {
  const listed = providers ?? [];
  if (listed.some((provider) => provider.id === ACTUALYZE_PROVIDER_ID))
    return ACTUALYZE_PROVIDER_ID;
  const probed = listed.filter(
    (provider) => probeOf(provider) === ACTUALYZE_PROBE_ID,
  );
  return probed.length === 1 && probed[0]
    ? probed[0].id
    : ACTUALYZE_PROVIDER_ID;
}

// ── Endpoint ────────────────────────────────────────────────────────────

/**
 * Where the Actualyze provider points, reduced to what the dialog shows:
 * the origin (no credentials, path, or query) and whether the base URL
 * differs from the production one. The full URL is never kept.
 */
export interface ActualyzeEndpoint {
  /**
   * Undefined when the configured base URL is not an http(s) URL, or a
   * placeholder in its origin has no known value; `issue` then says which.
   */
  readonly origin: string | undefined;
  readonly customEndpoint: boolean;
  /** What is, or may be, missing from a base URL with placeholders. */
  readonly issue?: AddressIssue;
}

/** An endpoint whose base URL has placeholders, with the origin the server reported. */
export function placeholderEndpoint(
  placeholders: AddressPlaceholders,
  reported: CatalogProviderRecord["endpointOrigin"] | undefined,
): ActualyzeEndpoint {
  const { origin, issue } = shownAddress(placeholders, reported);
  // The path is not known here, so the endpoint counts as custom even on
  // production's origin.
  return {
    origin,
    customEndpoint: !placeholders.unusableVariable,
    ...(issue ? { issue } : {}),
  };
}

const BUILT_IN_URL = normalizeEndpointURL(ACTUALYZE_BASE_URL);

/** The production endpoint, which a listed provider without a base URL points at. */
export const BUILT_IN_ENDPOINT: ActualyzeEndpoint = {
  origin: new URL(ACTUALYZE_BASE_URL).origin,
  customEndpoint: false,
};

/**
 * The endpoint of a listed Actualyze provider from its `settings.baseURL`.
 * A missing base URL means the production one; anything else that is not
 * an http(s) URL is a custom endpoint without an origin, so no link points
 * at production by mistake. Any base URL other than production's, including
 * one that `ACTUALYZE_OPENAI_BASE_URL` supplied, is a custom endpoint.
 */
export function actualyzeEndpoint(baseURL: unknown): ActualyzeEndpoint {
  if (baseURL === undefined || baseURL === null || baseURL === "")
    return BUILT_IN_ENDPOINT;
  if (typeof baseURL !== "string")
    return { origin: undefined, customEndpoint: true };
  const normalized = normalizeEndpointURL(baseURL);
  const origin =
    normalized === undefined ? undefined : new URL(normalized).origin;
  if (origin === undefined || origin.includes("${"))
    return { origin: undefined, customEndpoint: true };
  return {
    origin,
    customEndpoint: normalized !== BUILT_IN_URL,
  };
}

/**
 * The endpoint the server half gives the built-in provider when no config
 * sets one, from this process's `ACTUALYZE_OPENAI_BASE_URL`; shown while the
 * provider is hidden for lack of a key. The terminal client's environment
 * matches the server's when the client starts its own server, and a client
 * of the background service sees only its own.
 */
export function defaultEndpoint(
  env: Readonly<Record<string, string | undefined>> = globalThis.process?.env ??
    {},
): ActualyzeEndpoint {
  const baseURL = actualyzeBaseURL(env);
  return baseURL === UNUSABLE_BASE_URL
    ? { origin: undefined, customEndpoint: false, issue: UNUSABLE_IN_TERMINAL }
    : actualyzeEndpoint(baseURL);
}

export { displayOrigin } from "./format";

export type ActualyzeLinkID = keyof typeof ACTUALYZE_LINK_PATHS;

export interface ActualyzeLink {
  readonly id: ActualyzeLinkID;
  readonly label: string;
  readonly url: string;
}

/** Page names as the Actualyze app labels them. */
const LINK_LABELS: Readonly<Record<ActualyzeLinkID, string>> = {
  apiKeys: "API Keys",
  catalog: "Catalog",
  budgets: "Budgets",
  usage: "Usage",
  troubleshooting: "Troubleshooting",
};

export const LINK_ORDER: readonly ActualyzeLinkID[] = [
  "apiKeys",
  "catalog",
  "budgets",
  "usage",
  "troubleshooting",
];

export function linkLabel(id: ActualyzeLinkID): string {
  return LINK_LABELS[id];
}

/** One app page on `origin`. */
export function actualyzeLink(
  origin: string,
  id: ActualyzeLinkID,
): ActualyzeLink {
  return {
    id,
    label: LINK_LABELS[id],
    url: `${origin}${ACTUALYZE_LINK_PATHS[id]}`,
  };
}

/** Every app page on `origin`, in links-screen order. */
export function actualyzeLinks(origin: string): ActualyzeLink[] {
  return LINK_ORDER.map((id) => actualyzeLink(origin, id));
}

/** Columns of a link's label column when the URL shares its line. */
export const LINK_LABEL_COLUMNS = 21;
/** Columns before a URL on its own line under the label. */
export const LINK_URL_INDENT = 6;

/**
 * How the links screen lays out `links` in `width` columns: the URL in a
 * column beside each label, or, when any URL would not fit there, every URL
 * on its own line under its label, so the list never mixes the two.
 */
export function linkLayout(
  links: readonly ActualyzeLink[],
  width: number,
  measure: (text: string) => number = (text) => text.length,
): "beside" | "below" {
  return links.every((link) => LINK_LABEL_COLUMNS + measure(link.url) <= width)
    ? "beside"
    : "below";
}

/** The app page that helps with a failure: API keys for 401 and 403, Budgets for 402, Troubleshooting otherwise. */
export function failureLink(kind: ProviderFailureKind): ActualyzeLinkID {
  switch (kind) {
    case "unauthorized":
    case "forbidden":
      return "apiKeys";
    case "payment-required":
      return "budgets";
    default:
      return "troubleshooting";
  }
}

// ── Connection ──────────────────────────────────────────────────────────

/** The integration's active connection: a stored credential or an environment variable. */
export type ActiveConnection =
  | { readonly kind: "credential"; readonly label: string }
  | { readonly kind: "env"; readonly name: string };

/** What the dialog reads from the integration; connection info never carries a secret. */
export interface IntegrationFacts {
  /** `connections[0]`, which OpenCode keeps as the active connection. */
  readonly connection: ActiveConnection | undefined;
  /** The integration offers a plain key method with no form fields. */
  readonly keyMethod: boolean;
}

/** The fields of OpenCode's `IntegrationInfo` the dialog reads. */
export interface IntegrationShape {
  readonly methods?: readonly {
    readonly type?: unknown;
    readonly form?: unknown;
  }[];
  readonly connections?: readonly {
    readonly type?: unknown;
    readonly label?: unknown;
    readonly name?: unknown;
  }[];
}

function activeConnection(
  integration: IntegrationShape,
): ActiveConnection | undefined {
  const first = integration.connections?.[0];
  if (!first) return undefined;
  if (first.type === "env")
    return {
      kind: "env",
      name: typeof first.name === "string" ? first.name : "",
    };
  return {
    kind: "credential",
    label: typeof first.label === "string" ? first.label : "",
  };
}

export function integrationFacts(
  integration: IntegrationShape | undefined,
): IntegrationFacts {
  if (!integration) return { connection: undefined, keyMethod: false };
  return {
    connection: activeConnection(integration),
    keyMethod: (integration.methods ?? []).some(
      (method) => method.type === "key" && method.form === undefined,
    ),
  };
}

/**
 * Whether `k` may run the key flow: the provider's integration is the
 * `actualyze` integration, and it offers a plain key method.
 */
export function canEnterKey(
  providerIntegrationID: string,
  facts: IntegrationFacts | undefined,
): boolean {
  return (
    providerIntegrationID === ACTUALYZE_INTEGRATION_ID &&
    facts?.keyMethod === true
  );
}

/**
 * How the status line names the key in use: `settings.apiKey` when
 * discovery reads it, else the active connection's label in quotes, or the
 * environment variable's name.
 */
export function keyLabel(
  connection: ActiveConnection | undefined,
  credentialSource: CredentialSource | undefined,
): string | undefined {
  if (credentialSource === "settings") return "settings.apiKey";
  if (!connection) return undefined;
  if (connection.kind === "env") return connection.name;
  return `"${connection.label}"`;
}

// ── Pending key ─────────────────────────────────────────────────────────

export type PendingPhase = "saving" | "saved" | "unconfirmed";

/** A key this TUI submitted in an `/actualyze` session. */
export interface PendingMarker {
  readonly session: number;
  readonly phase: PendingPhase;
  /** The provider the dialog showed at submit, whose record the epoch is from. */
  readonly providerIDAtSubmit: string;
  /** The record's `credentialEpoch` at submit, or -1 without a record. */
  readonly epochAtSubmit: number;
  /** The catalog payload's `instanceID` at submit, if one was read. */
  readonly instanceIDAtSubmit: string | undefined;
  /** `Date.now()` when the save was confirmed, for the "still checking" hint. */
  readonly savedAt?: number;
}

export type PendingEvent =
  | {
      readonly type: "submit";
      readonly session: number;
      readonly providerIDAtSubmit: string;
      readonly epochAtSubmit: number;
      readonly instanceIDAtSubmit: string | undefined;
    }
  | { readonly type: "resolved"; readonly session: number; readonly at: number }
  | { readonly type: "rejected"; readonly session: number }
  | { readonly type: "checked" }
  | { readonly type: "ended"; readonly session: number };

/**
 * The pending marker after `event`. A submit replaces any marker; a save
 * completion applies only to the saving marker of its own session; a
 * rejection or timeout is "unconfirmed" because OpenCode may have stored
 * the key before the error; `checked` clears a saved marker once the
 * catalog answers for the new credential; the end of its session clears it.
 */
export function reducePending(
  marker: PendingMarker | undefined,
  event: PendingEvent,
): PendingMarker | undefined {
  switch (event.type) {
    case "submit":
      return {
        session: event.session,
        phase: "saving",
        providerIDAtSubmit: event.providerIDAtSubmit,
        epochAtSubmit: event.epochAtSubmit,
        instanceIDAtSubmit: event.instanceIDAtSubmit,
      };
    case "resolved":
      return marker?.session === event.session && marker.phase === "saving"
        ? { ...marker, phase: "saved", savedAt: event.at }
        : marker;
    case "rejected":
      return marker?.session === event.session && marker.phase === "saving"
        ? { ...marker, phase: "unconfirmed" }
        : marker;
    case "checked":
      return marker?.phase === "saved" ? undefined : marker;
    case "ended":
      return marker?.session === event.session ? undefined : marker;
  }
}

/** The record of `providerID` in `payload`, if it has one. */
function recordOf(
  payload: CatalogPayload | undefined,
  providerID: string,
): CatalogProviderRecord | undefined {
  return payload?.providers.find((item) => item.id === providerID);
}

/** The submit event for the catalog the dialog last read and the provider it shows. */
export function submitEvent(
  session: number,
  payload: CatalogPayload | undefined,
  providerID: string,
): Extract<PendingEvent, { type: "submit" }> {
  const record = recordOf(payload, providerID);
  return {
    type: "submit",
    session,
    providerIDAtSubmit: providerID,
    epochAtSubmit: record?.credentialEpoch ?? -1,
    instanceIDAtSubmit: payload?.instanceID,
  };
}

// ── State ───────────────────────────────────────────────────────────────

/** A record is current when its result belongs to its credential. */
export function isCurrent(record: CatalogProviderRecord): boolean {
  return record.resultEpoch === record.credentialEpoch;
}

/**
 * Whether a saved key still waits for the catalog: no current record yet,
 * or one whose credential epoch is not past the submit. After a server
 * reload or restart (another `instanceID`) epochs restart, and another
 * provider's record has epochs of its own, so in both cases any current
 * record counts as new.
 */
export function awaitingCheck(
  marker: PendingMarker,
  payload: CatalogPayload | undefined,
  providerID: string,
): boolean {
  const record = recordOf(payload, providerID);
  if (!record || !isCurrent(record)) return true;
  const baseline =
    payload?.instanceID === marker.instanceIDAtSubmit &&
    providerID === marker.providerIDAtSubmit
      ? marker.epochAtSubmit
      : -1;
  return record.credentialEpoch <= baseline;
}

export type ActualyzeRow =
  | "saving"
  | "unconfirmed"
  | "server-unavailable"
  | "not-managed"
  | "held"
  | "checking"
  | "no-key"
  | "resolving"
  | "discovering"
  | "failure"
  | "empty"
  | "ready";

/** Every input the state table reads. */
export interface ActualyzeInputs {
  /** The provider the dialog shows; see `actualyzeProviderID`. */
  readonly providerID: string;
  readonly pending: PendingMarker | undefined;
  /** The catalog RPC: not read yet, failed or invalid, or answered. */
  readonly server: "loading" | "unavailable" | "ready";
  /** The payload when `server` is `ready`. */
  readonly payload: CatalogPayload | undefined;
  /** Whether the integration has a connection; undefined until it is read. */
  readonly connected: boolean | undefined;
}

export interface ActualyzeState {
  readonly row: ActualyzeRow;
  /** The record of the provider the dialog shows, when the payload has one. */
  readonly record: CatalogProviderRecord | undefined;
}

/**
 * The `/actualyze` state, highest priority first. Rows that show a
 * discovery result need a current record; every combination no other row
 * claims is `resolving`. A `held` record gets no discovery until OpenCode
 * restarts, so it outranks every row that waits for one. Another
 * definition of `actualyze` concerns only that provider.
 */
export function deriveActualyzeState(inputs: ActualyzeInputs): ActualyzeState {
  const payload = inputs.server === "ready" ? inputs.payload : undefined;
  const record = recordOf(payload, inputs.providerID);
  const at = (row: ActualyzeRow): ActualyzeState => ({ row, record });
  const pending = inputs.pending;
  if (pending?.phase === "saving") return at("saving");
  if (pending?.phase === "unconfirmed") return at("unconfirmed");
  if (inputs.server === "unavailable") return at("server-unavailable");
  if (
    inputs.providerID === ACTUALYZE_PROVIDER_ID &&
    payload?.builtIn.actualyze === "foreign"
  )
    return at("not-managed");
  if (record?.held === true) return at("held");
  if (
    pending?.phase === "saved" &&
    awaitingCheck(pending, payload, inputs.providerID)
  )
    return at("checking");
  // While the catalog loads, a missing record says nothing yet: a
  // `settings.apiKey` user has no connection either.
  if (
    inputs.server !== "loading" &&
    inputs.connected === false &&
    (!record || record.credentialSource === "none")
  )
    return at("no-key");
  if (
    inputs.connected === true &&
    (!record ||
      payload?.status === "pending" ||
      record.credentialSource === "unresolved" ||
      !isCurrent(record))
  )
    return at("resolving");
  if (!record || !isCurrent(record)) return at("resolving");
  if (record.discovering && record.lastGoodAt === null)
    return at("discovering");
  if (record.failure !== null) return at("failure");
  if (record.lastGoodAt !== null)
    return at(record.models.length === 0 ? "empty" : "ready");
  return at("resolving");
}

/** The record's inventory from the last good discovery, if it has one. */
export function hasInventory(
  record: CatalogProviderRecord | undefined,
): boolean {
  return (
    record !== undefined &&
    record.lastGoodAt !== null &&
    record.models.length > 0
  );
}

/** Rows that also show the header-auth notice when headers replace the key. */
export const RESULT_ROWS: ReadonlySet<ActualyzeRow> = new Set<ActualyzeRow>([
  "held",
  "discovering",
  "failure",
  "empty",
  "ready",
]);

// ── Status line and hints ───────────────────────────────────────────────

/** A part of the status line after its headline; whole parts with the highest `drop` go first. */
export interface StatusPart {
  readonly text: string;
  readonly drop: number;
}

/** Columns before each status part: " · ". */
const STATUS_SEPARATOR = 3;

/**
 * The status parts that fit in `width` columns after a headline of
 * `headWidth` columns, in their order. Parts are dropped whole, the highest
 * `drop` first and the later one on a tie, so the line never ends in a
 * separator or a cut word.
 */
export function fitStatusParts<Part extends StatusPart>(
  headWidth: number,
  parts: readonly Part[],
  width: number,
  measure: (text: string) => number = (text) => text.length,
): Part[] {
  const kept = parts.filter((part) => part.text.length > 0);
  const used = (): number =>
    kept.reduce(
      (sum, part) => sum + STATUS_SEPARATOR + measure(part.text),
      headWidth,
    );
  while (kept.length > 0 && used() > width) {
    let drop = 0;
    for (const [index, part] of kept.entries())
      if (part.drop >= (kept[drop]?.drop ?? 0)) drop = index;
    kept.splice(drop, 1);
  }
  return kept;
}

/**
 * Keys in the order every `/actualyze` card and footer lists them: the key
 * action, retry, copy link, links, connections, all providers.
 */
export const ACTION_ORDER: readonly string[] = ["k", "r", "y", "l", "c", "b"];

/** `items` sorted by `ACTION_ORDER`; keys outside it keep their place after those in it. */
export function inActionOrder<Item extends { readonly key: string }>(
  items: readonly Item[],
): Item[] {
  const rank = (item: Item): number => {
    const index = ACTION_ORDER.indexOf(item.key);
    return index < 0 ? ACTION_ORDER.length : index;
  };
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index)
    .map(({ item }) => item);
}

/** The retry hint: "retry (59 s)" while a refresh waits, "retry" once it may run. */
export function retryTitle(wait: number | undefined): string {
  return wait === undefined ? "retry" : `retry (${wait} s)`;
}

/** The sentence that tells when `r` works. */
export function retrySentence(wait: number | undefined): string {
  return wait === undefined
    ? "Retry with r."
    : "Retry with r once the wait ends.";
}

// ── Sessions ────────────────────────────────────────────────────────────

/**
 * `/actualyze` sessions of one plugin instance. A session starts when the
 * command opens and ends when its dialog closes for any reason but the key
 * prompt round trip; only the latest session is active, so a completion
 * that arrives for an earlier one changes nothing.
 */
export interface SessionTracker {
  /** Start a session at `directory`; any earlier session ends. */
  start(directory: string): number;
  end(session: number): void;
  /** Whether `session` is the active one and still at `directory`. */
  accepts(session: number, directory: string | undefined): boolean;
  active(): number | undefined;
}

export function createSessionTracker(): SessionTracker {
  let next = 1;
  let current: { id: number; directory: string } | undefined;
  return {
    start(directory) {
      const id = next;
      next += 1;
      current = { id, directory };
      return id;
    },
    end(session) {
      if (current?.id === session) current = undefined;
    },
    accepts(session, directory) {
      return current?.id === session && current.directory === directory;
    },
    active() {
      return current?.id;
    },
  };
}
