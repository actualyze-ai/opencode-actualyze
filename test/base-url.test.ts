import { describe, expect, it } from "vitest";
import {
  addressPlaceholders,
  shownAddress,
  type ShownAddress,
} from "../src/base-url";
import { knownScalar, unknownScalar } from "../src/catalog-evidence";
import { UNUSABLE_BASE_URL } from "../src/constants";

type Provider = NonNullable<Parameters<typeof addressPlaceholders>[0]>;

const known = (origin: string) =>
  knownScalar(origin, "pre-existing", "configured");
/** A record whose address formed no URL. */
const UNKNOWN = unknownScalar<string>();
const NO_RECORD = undefined;

type Reported = Parameters<typeof shownAddress>[1];

function shown(
  baseURL: string,
  reported: Reported,
  provider: Partial<Provider> = {},
): ShownAddress {
  const placeholders = addressPlaceholders({
    id: "gw",
    ...provider,
    settings: { baseURL, ...provider.settings },
  });
  if (!placeholders) throw new Error(`no placeholder found in ${baseURL}`);
  return shownAddress(placeholders, reported);
}

describe("addressPlaceholders", () => {
  it.each([
    ["no provider", undefined],
    ["no base URL", { id: "gw" }],
    ["a base URL that is not a string", { id: "gw", settings: { baseURL: 1 } }],
    [
      "a base URL without a placeholder",
      {
        id: "gw",
        settings: { baseURL: "https://gw.example/$team/{a}/${}/v1" },
      },
    ],
  ])("is undefined for %s", (_label, provider) => {
    expect(addressPlaceholders(provider)).toBeUndefined();
  });
});

describe("the address shown for a base URL with placeholders", () => {
  it.each<[string, string, Reported, string]>([
    [
      "a host variable is unset, although URL parsing lowercased its name",
      "https://${GW_HOST}/v1",
      known("https://${gw_host}"),
      "GW_HOST is not set",
    ],
    [
      "a variable for the whole origin gives no URL",
      "${GW_ORIGIN}/v1",
      UNKNOWN,
      "GW_ORIGIN is unset or not a URL",
    ],
    [
      "a port variable gives no URL",
      "https://gw.example:${GW_PORT}/v1",
      UNKNOWN,
      "GW_PORT is unset or not a URL",
    ],
    [
      "only one of several host variables is unset",
      "https://${GW_NAME}.${GW_ZONE}.example/v1",
      known("https://${gw_name}.eu.example"),
      "GW_NAME is not set",
    ],
    [
      "several host variables are unset",
      "https://${GW_NAME}.${GW_ZONE}.example/v1",
      known("https://${gw_name}.${gw_zone}.example"),
      "GW_NAME and GW_ZONE are not set",
    ],
    [
      "several variables together give no URL",
      "${GW_SCHEME}://${GW_HOST}:${GW_PORT}/v1",
      UNKNOWN,
      "GW_SCHEME, GW_HOST and GW_PORT do not form a URL",
    ],
    [
      "the variable's own value holds another placeholder",
      "https://${GW_HOST}/v1",
      known("https://${other}.example"),
      "GW_HOST is unset or not a URL",
    ],
    [
      "both a host and a path variable exist and the host's is unset",
      "https://${GW_HOST}/${TENANT}/v1",
      known("https://${gw_host}"),
      "GW_HOST is not set",
    ],
    [
      "a name is not a valid identifier",
      "https://${GW HOST!}/v1",
      UNKNOWN,
      "a variable is unset or not a URL",
    ],
    [
      "one of several names is not a valid identifier",
      "https://${GW_NAME}.${1-x}/v1",
      UNKNOWN,
      "variables do not form a URL",
    ],
  ])(
    "has no origin and a blocking issue when %s",
    (_label, baseURL, reported, summary) => {
      expect(shown(baseURL, reported)).toMatchObject({
        origin: undefined,
        issue: { kind: "blocking", summary },
      });
    },
  );

  it.each([
    ["the host", "https://${GW_HOST}/v1", "address uses GW_HOST"],
    ["the whole origin", "${GW_ORIGIN}/v1", "address uses GW_ORIGIN"],
    [
      "several parts of the origin",
      "https://${GW_HOST}:${GW_PORT}/v1",
      "address uses GW_HOST and GW_PORT",
    ],
  ])(
    "claims nothing is missing from %s before the server has a record",
    (_label, baseURL, summary) => {
      expect(shown(baseURL, NO_RECORD)).toMatchObject({
        origin: undefined,
        issue: { kind: "unknown", summary },
      });
    },
  );

  it.each([
    ["https://${GW_HOST}/v1", "https://gw.example"],
    ["${GW_ORIGIN}/v1", "https://gw.example"],
    ["https://gw.example:${GW_PORT}/v1", "https://gw.example:8443"],
  ])("is the reported origin without an issue for %s", (baseURL, origin) => {
    expect(shown(baseURL, known(origin))).toEqual({
      origin,
      issue: undefined,
    });
  });

  it.each<[string, string, Reported, string]>([
    [
      "the path, without a record",
      "https://gw.example/${TENANT}/v1",
      NO_RECORD,
      "TENANT may not be set",
    ],
    [
      "the path and the query",
      "https://gw.example/${TENANT}/v1?zone=${ZONE}",
      known("https://gw.example"),
      "TENANT or ZONE may not be set",
    ],
    [
      "the path, next to a host variable that is set",
      "https://${GW_HOST}/${TENANT}/v1",
      known("https://gw.example"),
      "TENANT may not be set",
    ],
    [
      "the user info",
      "https://${GW_USER}:${GW_PASS}@gw.example/v1",
      known("https://gw.example"),
      "GW_USER or GW_PASS may not be set",
    ],
  ])(
    "keeps the origin and a possible issue for a variable in %s",
    (_label, baseURL, reported, summary) => {
      expect(shown(baseURL, reported)).toMatchObject({
        origin: "https://gw.example",
        issue: { kind: "possible", summary },
      });
    },
  );

  it("has neither an origin nor an issue for another scheme, which no variable can repair", () => {
    expect(shown("ftp://${GW_HOST}/v1", UNKNOWN)).toEqual({
      origin: undefined,
      issue: undefined,
    });
  });

  it.each<[string, Partial<Provider>]>([
    ["a canonical ID", { canonical: "openai" }],
    ["another integration", { integrationID: "console" }],
  ])(
    "says the variables are never filled in for a provider with %s",
    (_label, provider) => {
      const host = shown(
        "https://${GW_HOST}/${TENANT}/v1",
        known("https://${gw_host}"),
        provider,
      );
      expect(host).toMatchObject({
        origin: undefined,
        issue: {
          kind: "blocking",
          summary: "GW_HOST and TENANT are not filled in",
        },
      });
      expect(host.issue?.advice).toMatch(/full address/);
      expect(host.issue?.advice).not.toMatch(/environment/);

      expect(
        shown("https://gw.example/${TENANT}/v1", NO_RECORD, provider),
      ).toMatchObject({
        origin: "https://gw.example",
        issue: { kind: "blocking", summary: "TENANT is not filled in" },
      });
    },
  );

  it("fills in variables for a provider whose integration has its own ID", () => {
    expect(
      shown("https://${GW_HOST}/v1", known("https://${gw_host}"), {
        integrationID: "gw",
      }).issue?.summary,
    ).toBe("GW_HOST is not set");
  });

  it("blames settings.region for an AWS_REGION that stays only when the setting exists", () => {
    const baseURL = "https://${AWS_REGION}.gw.example/v1";
    const reported = known("https://${aws_region}.gw.example");
    expect(
      shown(baseURL, reported, { settings: { region: "eu-west-1" } }).issue,
    ).toMatchObject({
      kind: "blocking",
      summary: "AWS_REGION differs from settings.region",
    });
    expect(shown(baseURL, reported).issue?.summary).toBe(
      "AWS_REGION is not set",
    );
  });

  it("names every unusable variable when AWS_REGION is one of them", () => {
    const issue = shown(
      "https://${GW_NAME}.${AWS_REGION}.example/v1",
      known("https://${gw_name}.${aws_region}.example"),
      { settings: { region: "eu-west-1" } },
    ).issue;
    expect(issue?.summary).toBe("GW_NAME and AWS_REGION have no usable value");
    expect(issue?.advice).toMatch(/GW_NAME and AWS_REGION.*settings\.region/);
  });

  it("mentions settings.region for an AWS_REGION in the path only when the setting exists", () => {
    const advice = (settings: Record<string, unknown>) =>
      shown(
        "https://gw.example/${AWS_REGION}/v1",
        known("https://gw.example"),
        {
          settings,
        },
      ).issue?.advice;
    expect(advice({ region: "eu-west-1" })).toContain("settings.region");
    expect(advice({})).not.toContain("settings.region");
  });

  it("names a scheme variable in front of user info", () => {
    const { origin, issue } = shown(
      "${GW_SCHEME}://alice:hunter2@gw.example/v1",
      UNKNOWN,
    );
    expect(origin).toBeUndefined();
    expect(issue?.summary).toBe("GW_SCHEME is unset or not a URL");
  });

  it("claims nothing about a provider it does not fill in before a record exists", () => {
    expect(
      shown("https://${GW_HOST}/v1", NO_RECORD, { canonical: "openai" }).issue
        ?.kind,
    ).toBe("unknown");
  });

  it.each<[string, Reported]>([
    ["without a record", NO_RECORD],
    ["with the record of an address that formed no URL", UNKNOWN],
    ["with an origin kept from before", known("https://app.actualyze.ai")],
  ])(
    "blames ACTUALYZE_OPENAI_BASE_URL for the built-in provider's unusable address %s",
    (_label, reported) => {
      const { origin, issue } = shown(UNUSABLE_BASE_URL, reported, {
        id: "actualyze",
        integrationID: "actualyze",
      });
      expect(origin).toBeUndefined();
      expect(issue?.kind).toBe("blocking");
      expect(issue?.summary).toBe(
        "ACTUALYZE_OPENAI_BASE_URL is not a usable address",
      );
      expect(issue?.unusableVariable).toBe("server");
      expect(issue?.advice).toMatch(
        /environment of OpenCode's server, set ACTUALYZE_OPENAI_BASE_URL to a full address/,
      );
      expect(issue?.advice).toMatch(/unset it to use app\.actualyze\.ai/);
      expect(issue?.advice).not.toMatch(/settings\.baseURL|this terminal/i);
    },
  );

  it.each<[string, Reported, Partial<Provider>]>([
    ["without a record", NO_RECORD, {}],
    ["with an unknown origin", UNKNOWN, {}],
    ["with an unset host", known("https://${gw_host}"), {}],
    ["with a full origin", known("https://gw.example"), {}],
    ["when nothing is filled in", UNKNOWN, { canonical: "openai" }],
  ])("never holds a user name or password %s", (_label, reported, provider) => {
    for (const baseURL of [
      "https://alice:hunter2@${GW_HOST}/${TENANT}/v1",
      "https://alice:hunter2@gw.example/${TENANT}/v1",
      "https://alice:hunter2${PASS_END}@${GW_HOST}/v1",
    ]) {
      const placeholders = addressPlaceholders({
        id: "gw",
        ...provider,
        settings: { baseURL },
      });
      const output = JSON.stringify([
        placeholders,
        shown(baseURL, reported, provider),
      ]);
      expect(output).not.toMatch(/alice|hunter2/);
    }
  });
});
