/**
 * `${NAME}` placeholders in `settings.baseURL`: the server half's expansion,
 * and what the TUI says about an address that keeps one. The TUI never
 * expands, because the server's environment can differ from its own; it
 * works out from the origin the server reported which variable is missing.
 */
import {
  sanitizeEndpointOrigin,
  type CatalogProviderRecord,
} from "./catalog-evidence";

const PLACEHOLDER = /\$\{([^}]+)\}/g;

/**
 * `baseURL` with each `${NAME}` replaced from the environment, as OpenCode
 * does when it resolves a model (`prepareProviderURL`). A placeholder whose
 * variable is unset stays, and `discoverProvider` sends nothing for it.
 * `${AWS_REGION}` also stays when `settings.region` names another region,
 * because only newer releases prefer that setting.
 */
export function expandBaseURL(
  baseURL: string,
  region: unknown,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return baseURL.replace(PLACEHOLDER, (placeholder, name: string) =>
    name === "AWS_REGION" && typeof region === "string" && region !== env[name]
      ? placeholder
      : (env[name] ?? placeholder),
  );
}

interface AddressedProvider {
  readonly id: string;
  readonly canonical?: string;
  readonly integrationID?: string;
  readonly settings?: Readonly<Record<string, unknown>>;
}

/**
 * Whether discovery expands the provider's placeholders. A provider the
 * OpenCode Console supplies belongs to another integration, and one with a
 * `canonical` can inherit its address. Console config cannot read variables
 * with `{env:NAME}`, so it must not make discovery send one.
 */
export function expandsPlaceholders(provider: AddressedProvider): boolean {
  return (
    (provider.integrationID ?? provider.id) === provider.id &&
    provider.canonical === undefined
  );
}

/** The placeholders of a base URL, without the rest of the URL. */
export interface AddressPlaceholders {
  /** Variable names in the host and port, or in the whole origin. */
  readonly origin: readonly string[];
  /** Every other variable name, such as one in the path. */
  readonly rest: readonly string[];
  /** The origin `settings.baseURL` itself gives, when it has no placeholder. */
  readonly fixedOrigin: string | undefined;
  /** See {@link expandsPlaceholders}. */
  readonly expanded: boolean;
  /** `settings.region` is set, which can keep `${AWS_REGION}`. */
  readonly region: boolean;
}

function namesIn(text: string): string[] {
  return [
    ...new Set([...text.matchAll(PLACEHOLDER)].map((match) => match[1] ?? "")),
  ];
}

/** Undefined when the base URL has no placeholder. */
export function addressPlaceholders(
  provider: AddressedProvider | undefined,
): AddressPlaceholders | undefined {
  const baseURL = provider?.settings?.baseURL;
  if (!provider || typeof baseURL !== "string") return undefined;
  const names = namesIn(baseURL);
  if (names.length === 0) return undefined;
  // Another scheme stays not http(s) whatever the variables hold.
  const authority = /^(?!https?:)[a-z][a-z0-9+.-]*:\/\//i.test(baseURL)
    ? ""
    : (/^(?:[^/?#]*:\/\/)?[^/?#]*/.exec(baseURL)?.[0] ?? "");
  const origin = namesIn(authority.replace(/(^|:\/\/)[^/]*@/, "$1"));
  const fixed = sanitizeEndpointOrigin(baseURL);
  return {
    origin,
    rest: names.filter((name) => !origin.includes(name)),
    fixedOrigin: fixed?.includes("${") ? undefined : fixed,
    expanded: expandsPlaceholders(provider),
    region: typeof provider.settings?.region === "string",
  };
}

/** Why an address with placeholders is, or may be, incomplete. */
export interface AddressIssue {
  /**
   * `blocking` when discovery cannot use the address, `possible` when a
   * variable outside the origin may be unset, which the server does not
   * report, and `unknown` when the server has not reported an origin yet.
   */
  readonly kind: "blocking" | "possible" | "unknown";
  /** A short phrase without a period, such as "GW_HOST is not set". */
  readonly summary: string;
  /** What to do, in one or two sentences. */
  readonly advice: string;
}

export interface ShownAddress {
  /** Undefined unless it is an origin without a placeholder. */
  readonly origin: string | undefined;
  readonly issue: AddressIssue | undefined;
}

/** `names` as prose; a name no shell could set is not repeated. */
function listNames(names: readonly string[], word: "and" | "or"): string {
  const shown = names.filter((name) => /^[A-Za-z_]\w{0,63}$/.test(name));
  if (shown.length === 0 || shown.length < names.length)
    return names.length === 1 || word === "or" ? "a variable" : "variables";
  return shown.length === 1
    ? (shown[0] ?? "")
    : `${shown.slice(0, -1).join(", ")} ${word} ${shown.at(-1)}`;
}

function blocking(
  names: readonly string[],
  problem: (one: boolean) => string,
  advice?: string,
): AddressIssue {
  const listed = listNames(names, "and");
  return {
    kind: "blocking",
    summary: `${listed} ${problem(names.length === 1)}`,
    advice:
      advice ??
      `Set ${listed} in the environment OpenCode starts from and restart OpenCode, or change settings.baseURL.`,
  };
}

/**
 * The origin to show for an address with placeholders, and what is wrong
 * with it. `reported` is the `endpointOrigin` of the server's record, or
 * undefined without a record.
 */
export function shownAddress(
  placeholders: AddressPlaceholders,
  reported: CatalogProviderRecord["endpointOrigin"] | undefined,
): ShownAddress {
  const { origin: names, rest, fixedOrigin } = placeholders;
  const value = reported?.state === "known" ? reported.value : undefined;
  const origin = value?.includes("${") ? undefined : (value ?? fixedOrigin);
  if (origin === undefined && names.length > 0 && reported === undefined)
    return {
      origin,
      issue: {
        kind: "unknown",
        summary: `address uses ${listNames(names, "and")}`,
        advice: "",
      },
    };
  if (!placeholders.expanded)
    return {
      origin,
      issue: blocking(
        [...names, ...rest],
        (one) => `${one ? "is" : "are"} not filled in`,
        "Model Scout fills in no variables for a provider that has a canonical ID or uses another integration, so it sends nothing. Set settings.baseURL to the full address.",
      ),
    };
  if (origin !== undefined)
    return {
      origin,
      issue:
        rest.length === 0
          ? undefined
          : {
              kind: "possible",
              summary: `${listNames(rest, "or")} may not be set`,
              advice: `Model Scout also sends nothing while ${listNames(rest, "or")} is not set in OpenCode's environment${placeholders.region && rest.includes("AWS_REGION") ? ", or AWS_REGION differs from settings.region" : ""}.`,
            },
    };
  if (names.length === 0) return { origin, issue: undefined };
  // URL parsing lowercases the host, and with it the names kept in it.
  const kept = new Set(namesIn(value ?? "").map((name) => name.toLowerCase()));
  const missing = names.filter((name) => kept.has(name.toLowerCase()));
  if (missing.length === 0)
    return {
      origin,
      issue: blocking(names, (one) =>
        one ? "is unset or not a URL" : "do not form a URL",
      ),
    };
  if (placeholders.region && missing.includes("AWS_REGION"))
    return {
      origin,
      issue: blocking(
        missing,
        (one) =>
          one ? "differs from settings.region" : "have no usable value",
        `Set ${listNames(missing, "and")} in the environment OpenCode starts from, with AWS_REGION the same as settings.region, and restart OpenCode, or change settings.baseURL.`,
      ),
    };
  return {
    origin,
    issue: blocking(missing, (one) => `${one ? "is" : "are"} not set`),
  };
}
