import { describe, it, expect } from "vitest";
import { probeOmlx } from "../../src/probes/omlx";
import { MAX_EFFORT_NAME_LENGTH, MAX_EFFORTS } from "../../src/probes/util";

const TOO_LONG = "x".repeat(MAX_EFFORT_NAME_LENGTH + 1);

describe("probeOmlx", () => {
  it("should extract metadata from oMLX status response", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "qwen3-30b-a3b",
            loaded: true,
            model_type: "llm",
            max_context_window: 131072,
            max_tokens: 32768,
            estimated_size: 20285680936,
          },
          {
            id: "gemma3-12b-it",
            loaded: false,
            model_type: "vlm",
            max_context_window: 262144,
            max_tokens: 16384,
            estimated_size: 8100000000,
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    expect(Object.keys(result.models)).toHaveLength(2);

    const llm = result.models["qwen3-30b-a3b"];
    expect(llm).toBeDefined();
    expect(llm.context).toBe(131072);
    expect(llm.maxTokens).toBe(32768);
    expect(llm.modelType).toBe("llm");
    expect(llm.vision).toBeUndefined();
    expect(llm.loaded).toBe(true);
    expect(llm.sizeBytes).toBe(20285680936);

    const vlm = result.models["gemma3-12b-it"];
    expect(vlm).toBeDefined();
    expect(vlm.context).toBe(262144);
    expect(vlm.maxTokens).toBe(16384);
    expect(vlm.modelType).toBe("vlm");
    expect(vlm.vision).toBe(true);
    expect(vlm.loaded).toBe(false);
    expect(vlm.sizeBytes).toBe(8100000000);
  });

  it("should handle network error gracefully", async () => {
    mockFetch.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const result = await probeOmlx("http://localhost:8000");
    expect(result).toEqual({ models: {} });
  });

  it("should handle timeout gracefully", async () => {
    const err = new DOMException("The operation was aborted.", "TimeoutError");
    mockFetch.mockRejectedValueOnce(err);

    const result = await probeOmlx("http://localhost:8000");
    expect(result).toEqual({ models: {} });
  });

  it("should handle malformed response gracefully", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({}),
    });

    const result = await probeOmlx("http://localhost:8000");
    expect(result).toEqual({ models: {} });
  });

  it("should omit nullable numeric fields from oMLX virtual models", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "MarkItDown",
            loaded: true,
            model_type: "markitdown",
            max_context_window: null,
            max_tokens: null,
            estimated_size: null,
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    expect(result.models["MarkItDown"]).toEqual({ loaded: true });
  });

  it("should omit non-finite numeric fields from probe metadata", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "unstable-metadata",
            loaded: true,
            model_type: "llm",
            max_context_window: Number.POSITIVE_INFINITY,
            max_tokens: Number.NaN,
            estimated_size: Number.NEGATIVE_INFINITY,
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    expect(result.models["unstable-metadata"]).toEqual({
      loaded: true,
      modelType: "llm",
    });
  });

  it("should handle non-OK HTTP response", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
    });

    const result = await probeOmlx("http://localhost:8000");
    expect(result).toEqual({ models: {} });
  });

  it("should work without apiKey", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ models: [] }),
    });

    await probeOmlx("http://localhost:8000");

    const callArgs = mockFetch.mock.calls[0];
    const headers = callArgs[1]?.headers as Record<string, string>;
    expect(headers["Authorization"]).toBeUndefined();
  });

  it("should include apiKey in Authorization header when provided", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ models: [] }),
    });

    await probeOmlx("http://localhost:8000", "test-key-123");

    const callArgs = mockFetch.mock.calls[0];
    const headers = callArgs[1]?.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer test-key-123");
  });

  it("should not set toolCall", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "model-a",
            loaded: true,
            model_type: "llm",
            max_context_window: 8192,
          },
          {
            id: "model-b",
            loaded: false,
            model_type: "vlm",
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    for (const meta of Object.values(result.models)) {
      expect(meta.toolCall).toBeUndefined();
    }
  });

  it("should ignore unknown model_type values", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "whisper-large",
            loaded: true,
            model_type: "audio",
            max_context_window: 4096,
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    const model = result.models["whisper-large"];
    expect(model).toBeDefined();
    expect(model.modelType).toBeUndefined();
    expect(model.vision).toBeUndefined();
    expect(model.context).toBe(4096);
  });

  it("keys results by model_alias when the server serves an alias", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "deepseek-v3-q4",
            model_alias: "chat-model",
            loaded: true,
            model_type: "llm",
            max_context_window: 131072,
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    const aliased = result.models["chat-model"];
    expect(aliased).toBeDefined();
    expect(aliased.context).toBe(131072);
    expect(result.models["deepseek-v3-q4"]).toBeUndefined();
  });

  it("keys results by id when model_alias is null, empty, or non-string", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          { id: "plain-model", model_alias: null, loaded: true },
          { id: "blank-alias", model_alias: "", loaded: true },
          { id: "numeric-alias", model_alias: 42, loaded: true },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    expect(Object.keys(result.models).sort()).toEqual([
      "blank-alias",
      "numeric-alias",
      "plain-model",
    ]);
  });

  it("returns a __proto__ key as an ordinary own entry", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () =>
        JSON.parse(
          '{"models":[{"id":"__proto__","loaded":true,"max_context_window":4096},' +
            '{"id":"repo/model","model_alias":"constructor","loaded":false}]}',
        ) as unknown,
    });

    const result = await probeOmlx("http://localhost:8000");

    expect(Object.entries(result.models)).toEqual([
      ["__proto__", { loaded: true, context: 4096 }],
      ["constructor", { loaded: false }],
    ]);
    expect(Object.getPrototypeOf(result.models)).toBe(Object.prototype);
  });

  it("maps reasoning_efforts to reasoning and the exact effort set when levels are absent", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "reasoning-model",
            loaded: true,
            model_type: "llm",
            reasoning_efforts: ["low", "medium", "xhigh"],
            reasoning_levels: null,
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    const meta = result.models["reasoning-model"];
    expect(meta.reasoning).toBe(true);
    expect(meta.efforts).toEqual(["low", "medium", "xhigh"]);
  });

  it("maps reasoning_levels to reasoning and the exact stop set", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "level-model",
            loaded: true,
            model_type: "llm",
            reasoning_efforts: null,
            reasoning_levels: ["off", "low", "high", "max"],
            thinking_default: null,
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    const meta = result.models["level-model"];
    expect(meta.reasoning).toBe(true);
    expect(meta.efforts).toEqual(["off", "low", "high", "max"]);
  });

  it("prefers reasoning_levels over reasoning_efforts when both are reported", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "both-model",
            loaded: true,
            model_type: "llm",
            reasoning_efforts: ["low", "medium", "xhigh"],
            reasoning_levels: ["off", "low", "medium", "xhigh"],
            thinking_default: true,
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    const meta = result.models["both-model"];
    expect(meta.reasoning).toBe(true);
    expect(meta.efforts).toEqual(["off", "low", "medium", "xhigh"]);
  });

  it("maps toggle-only reasoning_levels to reasoning and the off stop alone", async () => {
    // `on` is a chat UI stop the server ignores as a reasoning_effort value.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "toggle-model",
            loaded: true,
            model_type: "llm",
            reasoning_efforts: null,
            reasoning_levels: ["off", "on"],
            thinking_default: true,
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    const meta = result.models["toggle-model"];
    expect(meta.reasoning).toBe(true);
    expect(meta.efforts).toEqual(["off"]);
  });

  it("drops the on stop from reasoning_levels but keeps it in reasoning_efforts", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "only-on",
            loaded: true,
            reasoning_levels: ["on"],
            reasoning_efforts: ["on", "high"],
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    const meta = result.models["only-on"];
    expect(meta.reasoning).toBe(true);
    expect(meta.efforts).toEqual(["on", "high"]);
  });

  it("keeps the non-empty string levels once each, in reported order", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "messy-levels",
            loaded: true,
            reasoning_levels: ["off", "low", "", null, 3, "low", "high", "off"],
          },
          {
            id: "messy-efforts",
            loaded: true,
            reasoning_efforts: ["high", {}, "low", "high", ""],
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    expect(result.models["messy-levels"].efforts).toEqual([
      "off",
      "low",
      "high",
    ]);
    expect(result.models["messy-efforts"].efforts).toEqual(["high", "low"]);
  });

  it.each([
    ["null", [null]],
    ["a number", [1]],
    ["an empty string", [""]],
    ["over-long names", [TOO_LONG]],
    ["on and over-long names", ["on", TOO_LONG]],
  ])(
    "falls back to reasoning_efforts when reasoning_levels holds only %s",
    async (_label, levels) => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          models: [
            {
              id: "fallback-model",
              loaded: true,
              reasoning_levels: levels,
              reasoning_efforts: ["xhigh"],
              thinking_default: false,
            },
          ],
        }),
      });

      const result = await probeOmlx("http://localhost:8000");

      const meta = result.models["fallback-model"];
      expect(meta.reasoning).toBe(true);
      expect(meta.efforts).toEqual(["xhigh"]);
    },
  );

  it("returns at most the effort limit of levels, and on takes no slot", async () => {
    const ladder = Array.from(
      { length: MAX_EFFORTS + 2 },
      (_, i) => `level-${i}`,
    );
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "long-ladder",
            loaded: true,
            reasoning_levels: ["off", "on", ...ladder],
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    expect(result.models["long-ladder"].efforts).toEqual([
      "off",
      ...ladder.slice(0, MAX_EFFORTS - 1),
    ]);
  });

  it("maps thinking_default true to reasoning without efforts", async () => {
    // A server older than reasoning_levels reports only thinking_default.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "thinking-model",
            loaded: true,
            model_type: "llm",
            reasoning_efforts: null,
            thinking_default: true,
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    const meta = result.models["thinking-model"];
    expect(meta.reasoning).toBe(true);
    expect(meta.efforts).toBeUndefined();
  });

  it("uses thinking_default when neither list has a valid entry", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "thinks",
            loaded: true,
            reasoning_levels: ["", null],
            reasoning_efforts: [7],
            thinking_default: true,
          },
          {
            id: "does-not-think",
            loaded: true,
            reasoning_levels: ["on"],
            reasoning_efforts: [""],
            thinking_default: false,
          },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    expect(result.models["thinks"].reasoning).toBe(true);
    expect(result.models["thinks"].efforts).toBeUndefined();
    expect(result.models["does-not-think"].reasoning).toBeUndefined();
    expect(result.models["does-not-think"].efforts).toBeUndefined();
  });

  it("leaves reasoning undefined when no reasoning field is reported", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "plain-llm",
            loaded: true,
            model_type: "llm",
            reasoning_efforts: null,
            reasoning_levels: null,
            thinking_default: null,
          },
          {
            id: "thinking-off",
            loaded: true,
            model_type: "llm",
            reasoning_efforts: [],
            reasoning_levels: [],
            thinking_default: false,
          },
          { id: "no-fields", loaded: true },
        ],
      }),
    });

    const result = await probeOmlx("http://localhost:8000");

    for (const id of ["plain-llm", "thinking-off", "no-fields"]) {
      expect(result.models[id].reasoning).toBeUndefined();
      expect(result.models[id].efforts).toBeUndefined();
    }
  });
});
