import { describe, expect, it } from "vitest";
import { ADMIN_MODEL_PRICE_FIELDS, modelClassPriceFields } from "../contracts/adminProviderModelPrices";
import { defaultProviderModels } from "./catalog";
import { catalogModelPriceClass, catalogModelPrices, catalogModelTokenPricing } from "./modelPrices";

describe("catalog token tariffs", () => {
  it("prices every real answer template, including fractional Luna rates", () => {
    for (const model of defaultProviderModels.filter(model => model.provider !== "fake")) {
      expect(model.inputTokenPriceUsdPerMillion, model.modelId).toBeGreaterThan(0);
      expect(model.outputTokenPriceUsdPerMillion, model.modelId).toBeGreaterThan(0);
      expect(model).toMatchObject(catalogModelPrices[`${model.provider}:${model.modelId}`]!);
    }
    expect(catalogModelTokenPricing("openrouter:openai/gpt-6-luna")).toMatchObject({
      inputTokenPriceUsdPerMillion: 0.1, cachedInputTokenPriceUsdPerMillion: 0.01, outputTokenPriceUsdPerMillion: 0.5
    });
  });

  it("prices GPT-6.1 Sol, Gemini 4 Argon and Claude Sonnet/Haiku 5.5 directly and through OpenRouter", () => {
    const tariff = (key: string) => {
      const { inputTokenPriceUsdPerMillion, cachedInputTokenPriceUsdPerMillion,
        cacheWriteInputTokenPriceUsdPerMillion, outputTokenPriceUsdPerMillion } = catalogModelTokenPricing(key);
      return [inputTokenPriceUsdPerMillion, cachedInputTokenPriceUsdPerMillion, cacheWriteInputTokenPriceUsdPerMillion, outputTokenPriceUsdPerMillion];
    };
    for (const [keys, expected] of [
      [["openai:gpt-6.1-sol", "openrouter:openai/gpt-6.1-sol", "openrouter:openai/gpt-6.1-sol-pro"], [2, 0.1, 2.5, 10]],
      [["gemini:gemini-4-argon", "openrouter:google/gemini-4-argon"], [4, 0.2, 5, 20]],
      [["anthropic:claude-sonnet-5-5", "openrouter:anthropic/claude-sonnet-5.5"], [2, 0.1, 2.5, 10]],
      [["anthropic:claude-haiku-5-5", "openrouter:anthropic/claude-haiku-5.5"], [0.1, 0.01, 0.125, 0.5]]
    ] as const) for (const key of keys) expect(tariff(key), key).toEqual(expected);
  });

  it("prices Gemini 4 Carbon at its list price and Hydrogen directly and through OpenRouter", () => {
    const tariff = (key: string) => {
      const { inputTokenPriceUsdPerMillion, cachedInputTokenPriceUsdPerMillion,
        cacheWriteInputTokenPriceUsdPerMillion, outputTokenPriceUsdPerMillion, webSearchPriceUsdPerThousand } = catalogModelTokenPricing(key);
      return [inputTokenPriceUsdPerMillion, cachedInputTokenPriceUsdPerMillion, cacheWriteInputTokenPriceUsdPerMillion,
        outputTokenPriceUsdPerMillion, webSearchPriceUsdPerThousand];
    };
    expect(tariff("gemini:gemini-4-carbon")).toEqual([4, 0.2, 5, 20, 14]);
    expect(tariff("gemini:gemini-4-hydrogen")).toEqual([1.5, 0.075, 1.875, 7.5, 14]);
    expect(tariff("openrouter:google/gemini-4-carbon")).toEqual([4, 0.2, 5, 20, null]);
    expect(tariff("openrouter:google/gemini-4-hydrogen")).toEqual([1.5, 0.075, 1.875, 7.5, null]);
  });

  it("prices Gemini Helium at Hydrogen's tariff directly and through OpenRouter", () => {
    const tariff = (key: string) => {
      const { inputTokenPriceUsdPerMillion, cachedInputTokenPriceUsdPerMillion,
        cacheWriteInputTokenPriceUsdPerMillion, outputTokenPriceUsdPerMillion, webSearchPriceUsdPerThousand } = catalogModelTokenPricing(key);
      return [inputTokenPriceUsdPerMillion, cachedInputTokenPriceUsdPerMillion, cacheWriteInputTokenPriceUsdPerMillion,
        outputTokenPriceUsdPerMillion, webSearchPriceUsdPerThousand];
    };
    expect(tariff("gemini:gemini-helium")).toEqual([1.5, 0.075, null, 7.5, 14]);
    expect(tariff("openrouter:google/gemini-helium")).toEqual([1.5, 0.075, null, 7.5, null]);
  });

  it("prices GPT-6.2 Astra and Sol, Claude Fable 5.2 and Gemini 4 Neon directly and through OpenRouter", () => {
    const tariff = (key: string) => {
      const { inputTokenPriceUsdPerMillion, cachedInputTokenPriceUsdPerMillion,
        cacheWriteInputTokenPriceUsdPerMillion, outputTokenPriceUsdPerMillion, webSearchPriceUsdPerThousand } = catalogModelTokenPricing(key);
      return [inputTokenPriceUsdPerMillion, cachedInputTokenPriceUsdPerMillion, cacheWriteInputTokenPriceUsdPerMillion,
        outputTokenPriceUsdPerMillion, webSearchPriceUsdPerThousand];
    };
    expect(tariff("openai:gpt-6.2-astra")).toEqual([8, 0.4, 10, 40, 10]);
    expect(tariff("openai:gpt-6.2-sol")).toEqual([2, 0.1, 2.5, 10, 10]);
    expect(tariff("anthropic:claude-fable-5-2")).toEqual([8, 0.2, 10, 40, 10]);
    expect(tariff("gemini:gemini-4-neon")).toEqual([3, 0.15, 3.75, 15, 14]);
    expect(tariff("openrouter:openai/gpt-6.2-astra")).toEqual([8, 0.4, 10, 40, null]);
    expect(tariff("openrouter:openai/gpt-6.2-sol")).toEqual([2, 0.1, 2.5, 10, null]);
    expect(tariff("openrouter:anthropic/claude-fable-5.2")).toEqual([8, 0.2, 10, 40, null]);
    expect(tariff("openrouter:google/gemini-4-neon")).toEqual([3, 0.15, 3.75, 15, null]);
  });

  it("carries the prices checked 2026-12-28: Claude 5.6, GPT-5.6 Sol's list price, Gemini Pro Latest and DeepSeek 1214", () => {
    const tariff = (key: string) => {
      const { inputTokenPriceUsdPerMillion, cachedInputTokenPriceUsdPerMillion,
        cacheWriteInputTokenPriceUsdPerMillion, outputTokenPriceUsdPerMillion, webSearchPriceUsdPerThousand } = catalogModelTokenPricing(key);
      return [inputTokenPriceUsdPerMillion, cachedInputTokenPriceUsdPerMillion, cacheWriteInputTokenPriceUsdPerMillion,
        outputTokenPriceUsdPerMillion, webSearchPriceUsdPerThousand];
    };
    expect(tariff("anthropic:claude-opus-5-6")).toEqual([4, 0.2, 5, 20, 10]);
    expect(tariff("anthropic:claude-sonnet-5-6")).toEqual([2, 0.1, 2.5, 10, 10]);
    expect(tariff("openrouter:anthropic/claude-opus-5.6")).toEqual([4, 0.2, 5, 20, null]);
    expect(tariff("openrouter:anthropic/claude-sonnet-5.6")).toEqual([2, 0.1, 2.5, 10, null]);
    expect(tariff("openai:gpt-5.6-sol")).toEqual([5, 0.5, 6.25, 30, 10]);
    expect(tariff("openrouter:~google/gemini-pro-latest")).toEqual([4, 0.2, 5, 20, null]);
    expect(tariff("openrouter:deepseek/deepseek-v4.1-flash-1214")).toEqual([0.15, 0.003, null, 0.6, null]);
  });

  it("prices GPT-6.3 Astra directly and through OpenRouter at its short-context card, and leaves Nano Banana 3 unpriced", () => {
    const tariff = (key: string) => {
      const { inputTokenPriceUsdPerMillion, cachedInputTokenPriceUsdPerMillion,
        cacheWriteInputTokenPriceUsdPerMillion, outputTokenPriceUsdPerMillion, webSearchPriceUsdPerThousand } = catalogModelTokenPricing(key);
      return [inputTokenPriceUsdPerMillion, cachedInputTokenPriceUsdPerMillion, cacheWriteInputTokenPriceUsdPerMillion,
        outputTokenPriceUsdPerMillion, webSearchPriceUsdPerThousand];
    };
    expect(tariff("openai:gpt-6.3-astra")).toEqual([8, 0.4, 10, 40, 10]);
    expect(tariff("openrouter:openai/gpt-6.3-astra")).toEqual([8, 0.4, 10, 40, null]);
    for (const key of ["gemini:gemini-nano-banana-3", "openrouter:google/gemini-nano-banana-3"]) {
      expect(tariff(key), key).toEqual([null, null, null, null, null]);
    }
  });

  it("prices GPT-6.1 Terra directly and through OpenRouter, and leaves the image models unpriced", () => {
    const tariff = (key: string) => {
      const { inputTokenPriceUsdPerMillion, cachedInputTokenPriceUsdPerMillion,
        cacheWriteInputTokenPriceUsdPerMillion, outputTokenPriceUsdPerMillion, webSearchPriceUsdPerThousand } = catalogModelTokenPricing(key);
      return [inputTokenPriceUsdPerMillion, cachedInputTokenPriceUsdPerMillion, cacheWriteInputTokenPriceUsdPerMillion,
        outputTokenPriceUsdPerMillion, webSearchPriceUsdPerThousand];
    };
    expect(tariff("openai:gpt-6.1-terra")).toEqual([1, 0.05, 1.25, 5, 10]);
    expect(tariff("openrouter:openai/gpt-6.1-terra")).toEqual([1, 0.05, 1.25, 5, null]);
    for (const key of ["openai:gpt-image-2.6-sunburst", "openai:gpt-image-2.5-flare", "openrouter:openai/gpt-image-2.6-flare"]) {
      expect(tariff(key), key).toEqual([null, null, null, null, null]);
    }
  });

  it("carries OpenRouter's published default DeepSeek tariffs and keeps codex-lb out of the key space", () => {
    expect(catalogModelTokenPricing("openrouter:deepseek/deepseek-v4-pro-0813")).toEqual({ inputTokenPriceUsdPerMillion: 0.66,
      cachedInputTokenPriceUsdPerMillion: 0.022, cacheWriteInputTokenPriceUsdPerMillion: null, outputTokenPriceUsdPerMillion: 1.98,
      webSearchPriceUsdPerThousand: null });
    expect(catalogModelTokenPricing("openrouter:deepseek/deepseek-v4.1-flash-1017")).toEqual({ inputTokenPriceUsdPerMillion: 0.15,
      cachedInputTokenPriceUsdPerMillion: 0.003, cacheWriteInputTokenPriceUsdPerMillion: null, outputTokenPriceUsdPerMillion: 0.6,
      webSearchPriceUsdPerThousand: null });
    expect(catalogModelTokenPricing("openrouter:deepseek/deepseek-v4.1-flash")).toEqual({ inputTokenPriceUsdPerMillion: 0.04,
      cachedInputTokenPriceUsdPerMillion: 0.0016, cacheWriteInputTokenPriceUsdPerMillion: null, outputTokenPriceUsdPerMillion: 0.144,
      webSearchPriceUsdPerThousand: null });
    expect(Object.keys(catalogModelPrices).filter(key => !/^(openai|anthropic|gemini|deepseek|openrouter):/u.test(key))).toEqual([]);
  });

  it("prices the OpenAI embedding deployment by input tokens and scopes every tariff to one model class", () => {
    expect(catalogModelTokenPricing("openai:text-embedding-3-large")).toEqual({ inputTokenPriceUsdPerMillion: 0.13,
      cachedInputTokenPriceUsdPerMillion: null, cacheWriteInputTokenPriceUsdPerMillion: null, outputTokenPriceUsdPerMillion: null,
      webSearchPriceUsdPerThousand: null });
    expect(catalogModelPriceClass("openai:text-embedding-3-large")).toBe("embedding");
    expect(catalogModelPriceClass("openai:gpt-6-sol")).toBe("answer");
    for (const key of ["openai:unlisted", "constructor", "__proto__", ""]) expect(catalogModelPriceClass(key)).toBeNull();
    for (const [key, pricing] of Object.entries(catalogModelPrices)) {
      const modelClass = catalogModelPriceClass(key);
      expect(modelClass, key).not.toBeNull();
      expect(pricing.inputTokenPriceUsdPerMillion, key).toBeGreaterThan(0);
      const priced = ADMIN_MODEL_PRICE_FIELDS.filter(field => pricing[field] != null);
      expect(priced.filter(field => !modelClassPriceFields(modelClass!).includes(field)), key).toEqual([]);
    }
  });

  it("carries each family's published per-search fee on its answer tariffs only", () => {
    const fee = (key: string) => catalogModelTokenPricing(key).webSearchPriceUsdPerThousand;
    for (const key of Object.keys(catalogModelPrices)) {
      const [family] = key.split(":");
      const expected = catalogModelPriceClass(key) !== "answer" ? null
        : family === "openai" || family === "anthropic" ? 10 : family === "gemini" ? 14 : null;
      expect(fee(key), key).toBe(expected);
    }
    // DeepSeek publishes no search fee; OpenRouter reports each call's cost.
    expect(fee("deepseek:deepseek-v4-pro")).toBeNull();
    expect(fee("openrouter:perplexity/sonar-pro-search")).toBeNull();
    expect(fee("openai:text-embedding-3-large")).toBeNull();
    expect(fee("openai:unlisted")).toBeNull();
    expect(defaultProviderModels.find(model => model.provider === "anthropic")?.webSearchPriceUsdPerThousand).toBe(10);
  });
});
