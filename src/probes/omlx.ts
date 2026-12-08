import type {
  ProbeContext,
  ProbeModelMeta,
  ProbeResult,
  ProviderProbe,
} from "./types";
import {
  buildHeaders,
  probeFetchJson,
  EMPTY_RESULT,
  isFiniteNumber,
} from "./util";

/** Status entry for a single model in the oMLX /v1/models/status response. */
interface OmlxModelStatus {
  id: string;
  loaded: boolean;
  /** ID the server serves the model under when it differs from `id`. */
  model_alias?: string | null;
  model_type?: string;
  /** Effort levels the chat template accepts (template detection; null when
   * it reads no `reasoning_effort`). */
  reasoning_efforts?: string[] | null;
  /** The chat reasoning slider stops the server publishes for clients: the
   * effort ladder with `off` prepended when the model has a thinking toggle,
   * or `off`/`on` for toggle-only models. `on` is a chat UI stop that the
   * server ignores as a `reasoning_effort` value. */
  reasoning_levels?: string[] | null;
  /** Whether the model thinks by default. */
  thinking_default?: boolean | null;
  max_context_window?: number | null;
  max_tokens?: number | null;
  estimated_size?: number | null;
}

/** Shape of the oMLX /v1/models/status response body. */
interface OmlxStatusResponse {
  models: OmlxModelStatus[];
}

/** The non-empty strings of a reported list, in order and without repeats. */
function reportedNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const item of value as unknown[]) {
    if (typeof item === "string" && item.length > 0 && !names.includes(item))
      names.push(item);
  }
  return names;
}

/**
 * Probe oMLX for model metadata via GET /v1/models/status.
 */
export const probeOmlx: ProviderProbe = async (
  baseURL: string,
  apiKey?: string,
  context?: ProbeContext,
): Promise<ProbeResult> => {
  try {
    const headers = buildHeaders(apiKey, context?.headers);

    const data = await probeFetchJson<OmlxStatusResponse>(
      `${baseURL}/v1/models/status`,
      "oMLX probe",
      { headers },
    );
    if (!data) return EMPTY_RESULT;
    // A Map, turned into an object at the end, keeps a key such as
    // `__proto__` as an ordinary entry.
    const models = new Map<string, ProbeModelMeta>();

    for (const entry of data.models ?? []) {
      const meta: ProbeModelMeta = {
        loaded: entry.loaded,
      };

      if (isFiniteNumber(entry.max_context_window)) {
        meta.context = entry.max_context_window;
      }
      if (isFiniteNumber(entry.max_tokens)) {
        meta.maxTokens = entry.max_tokens;
      }
      if (isFiniteNumber(entry.estimated_size)) {
        meta.sizeBytes = entry.estimated_size;
      }

      // Only map model_type when it's "llm" or "vlm"
      if (entry.model_type === "llm" || entry.model_type === "vlm") {
        meta.modelType = entry.model_type;
        if (entry.model_type === "vlm") {
          meta.vision = true;
        }
      }

      // Positive reasoning evidence only: `reasoning` stays undefined when
      // the server reports nothing, so it never claims what is unknown.
      // `reasoning_levels` is the server's published stop list (the effort
      // ladder plus the off/on toggle stops), so it wins. `reasoning_efforts`
      // is template detection that misses effort support the server injects
      // via family patches, so it is only the fallback. Every remaining
      // level is a valid `reasoning_effort`: the server turns thinking off
      // for `off` and passes the others to the chat template. `on` is
      // dropped, because only oMLX's own chat UI acts on it.
      const levels = reportedNames(entry.reasoning_levels).filter(
        (level) => level !== "on",
      );
      const efforts =
        levels.length > 0 ? levels : reportedNames(entry.reasoning_efforts);
      if (efforts.length > 0) {
        meta.reasoning = true;
        meta.efforts = efforts;
      } else if (entry.thinking_default === true) {
        // A server that publishes neither list still says the model thinks.
        // Discovery then emits its default effort variants.
        meta.reasoning = true;
      }

      // Servers that serve API aliases list the alias as the served ID and
      // the repo name here; discovery joins probe metas against served IDs,
      // so key by the alias exactly when the server reports one. oMLX
      // rejects an alias that equals another alias or a model's ID, so two
      // entries never share a key.
      const alias = entry.model_alias;
      const key =
        typeof alias === "string" && alias.length > 0 ? alias : entry.id;
      models.set(key, meta);
    }

    return { models: Object.fromEntries(models) };
  } catch {
    // Probe failed; degrade silently (never write to stdout/stderr).
    return EMPTY_RESULT;
  }
};
