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
   * or `off`/`on` for toggle-only models. */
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

/** A copied array when it holds at least one entry, else undefined. */
function nonEmptyArray(
  value: string[] | null | undefined,
): string[] | undefined {
  return Array.isArray(value) && value.length > 0 ? [...value] : undefined;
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
    const models: Record<string, ProbeModelMeta> = {};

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
      // ladder plus the off/on toggle stops), so it is authoritative and
      // emitted verbatim; `reasoning_efforts` is template detection that
      // misses effort support the server injects via family patches, so it
      // is only the fallback.
      const levels = nonEmptyArray(entry.reasoning_levels);
      const efforts = nonEmptyArray(entry.reasoning_efforts);
      if (levels) {
        meta.reasoning = true;
        meta.efforts = levels;
      } else if (efforts) {
        meta.reasoning = true;
        meta.efforts = efforts;
      } else if (entry.thinking_default === true) {
        meta.reasoning = true;
      }

      // Servers that serve API aliases list the alias as the served ID and
      // the repo name here; discovery joins probe metas against served IDs,
      // so key by the alias exactly when the server reports one.
      const alias = entry.model_alias;
      const key =
        typeof alias === "string" && alias.length > 0 ? alias : entry.id;
      models[key] = meta;
    }

    return { models };
  } catch {
    // Probe failed; degrade silently (never write to stdout/stderr).
    return EMPTY_RESULT;
  }
};
