import { describe, expect, it } from "vitest";
import {
  defaultProviderModels,
  defaultSearchStrategies,
  fallbackParameterControls,
  resolveProviderModelParameterControls
} from "./catalog";
import {
  availableSearchStrategiesForModel,
  buildCatalogModel,
  catalogModelWebSearch,
  isSearchCombinationCompatible,
  reconcileSearchPlanSelection,
  resolveSearchRouteForModel,
  toCatalogSearchStrategy,
  type CatalogSearchAvailability
} from "./catalogMatrix";
import { WEB_SEARCH_OPTION_ID } from "./search";

/** A catalog where nobody can search, for checks that are not about Search. */
const noSearch: CatalogSearchAvailability = { engine: null, entitled: false, inAnswerConnectionIds: [] };

describe("catalog capability matrix", () => {
  it.each([
    ["deepseek", "deepseek-flash", "deepseek_responses_native", "DeepSeek V4.1 Flash"],
    ["openrouter", "deepseek/deepseek-v4.1-flash-1214", "openrouter_chat_completions", "DeepSeek V4.1 Flash"],
    ["openrouter", "deepseek/deepseek-v4.1-flash-1017", "openrouter_chat_completions", "DeepSeek V4.1 Flash 1017"],
    ["openrouter", "deepseek/deepseek-v4.1-flash", "openrouter_chat_completions", "DeepSeek V4.1 Flash 0910"]
  ])("offers V4.1 Flash with vision through the %s adapter (%s)", (provider, modelId, adapterKind, displayName) => {
    const model = defaultProviderModels.find((entry) => entry.provider === provider && entry.modelId === modelId)!;
    expect(model).toMatchObject({
      adapterKind,
      contextWindow: 1_048_576,
      parameterControls: { maxOutputTokens: { maxValue: 384_000 } },
      upstreamModelId: modelId
    });
    const catalog = buildCatalogModel(model, noSearch);
    expect(catalog.displayName).toBe(displayName);
    expect(catalog.capabilities).toMatchObject({
      imageInput: true, nativeWebSearch: false, streaming: true, toolCalling: true
    });
  });

  it("enforces bounded Search combination policy without provider-id branches", () => {
    const options = [
      {
        executionModes: ["all_selected", "model_choice"] as const,
        kind: "web_search" as const,
        strategyId: "client-a"
      },
      {
        executionModes: ["all_selected", "model_choice"] as const,
        kind: "web_search" as const,
        strategyId: "client-b"
      },
      {
        executionModes: ["all_selected", "model_choice"] as const,
        kind: "gemini_google_search" as const,
        strategyId: "google-search"
      }
    ];

    expect(isSearchCombinationCompatible(
      ["client-a", "client-b"],
      options,
      "all_selected"
    )).toBe(true);
    expect(isSearchCombinationCompatible(
      ["google-search", "client-a"],
      options,
      "model_choice"
    )).toBe(true);
    expect(reconcileSearchPlanSelection(
      ["client-a", "google-search", "client-b", "client-a"],
      "all_selected",
      options
    )).toEqual({
      mode: "all_selected",
      optionIds: ["client-a", "google-search", "client-b"]
    });
  });

  it("exposes one OpenAI Search source to an OpenAI model", () => {
    const model = defaultProviderModels.find((entry) => entry.provider === "openai" && entry.modelId === "gpt-5.5");

    expect(model).toBeDefined();
    expect(availableSearchStrategiesForModel(model!, defaultSearchStrategies).sort()).toEqual([
      "openai-native-web-search",
      "search-disabled"
    ]);
  });

  it("requires an exact source connection for hosted Search", () => {
    const template = defaultProviderModels.find(
      (entry) => entry.providerFamily === "openai" && entry.upstreamModelId === "gpt-5.5"
    );
    expect(template).toBeDefined();

    const sameConnection = {
      ...template!,
      modelId: "deployment-opaque"
    };
    expect(availableSearchStrategiesForModel(sameConnection, defaultSearchStrategies)).toContain(
      "openai-native-web-search"
    );

    const compatible = {
      ...sameConnection,
      provider: "connection-opaque",
      adapterKind: "openai_responses_compatible" as const
    };
    expect(availableSearchStrategiesForModel(compatible, defaultSearchStrategies)).not.toContain(
      "openai-native-web-search");
  });

  it("keeps gpt-5.5 reasoning options aligned with accepted OpenAI effort values", () => {
    const model = defaultProviderModels.find((entry) => entry.provider === "openai" && entry.modelId === "gpt-5.5");

    expect(model?.contextWindow).toBe(1_050_000);
    expect(model?.parameterControls.reasoningEffort).toMatchObject({
      defaultValue: "medium",
      options: ["none", "low", "medium", "high", "xhigh"],
      supported: true
    });
    expect(model?.parameterControls.stream).toEqual({
      defaultValue: false,
      supported: true
    });
    expect(buildCatalogModel(model!, noSearch).capabilities.streaming).toBe(true);
    expect(buildCatalogModel(model!, noSearch).capabilities.toolCalling).toBe(true);
  });

  it("uses reported compatible reasoning controls and offers a mode only where it is configured", () => {
    const fallback = fallbackParameterControls({
      adapterKind: "openai_responses_compatible",
      provider: "opaque-compatible-connection",
      supportsReasoning: true
    });
    expect(fallback.reasoningEffort).toEqual({
      defaultValue: "medium",
      options: ["none", "low", "medium", "high", "xhigh", "max"],
      supported: true
    });
    // No probe proves a mode, so an unconfigured compatible model offers none
    // and its requests carry no `reasoning.mode`.
    expect(fallback.reasoningMode).toBeUndefined();
    expect(fallbackParameterControls({
      adapterKind: "openai_responses_compatible",
      provider: "opaque-compatible-connection",
      supportsReasoning: true,
      supportsReasoningMode: true
    }).reasoningMode).toBeUndefined();

    const reported = fallbackParameterControls({
      adapterKind: "openai_responses_compatible",
      defaultReasoningEffort: "low",
      defaultReasoningMode: "balanced",
      provider: "opaque-compatible-connection",
      reasoningEfforts: ["low", "high", "ultra"],
      reasoningModes: ["balanced", "deep"],
      supportsReasoning: true
    });
    expect(reported.reasoningEffort).toEqual({
      defaultValue: "low",
      options: ["low", "high", "ultra"],
      supported: true
    });
    expect(reported.reasoningMode).toEqual({
      defaultValue: "balanced",
      options: ["balanced", "deep"],
      supported: true
    });

    const chatWithoutModeMapping = fallbackParameterControls({
      adapterKind: "openai_chat_completions_compatible",
      provider: "opaque-compatible-connection",
      reasoningModes: ["standard", "pro"],
      supportsReasoning: true,
      supportsReasoningMode: false
    });
    const chatWithModeMapping = fallbackParameterControls({
      adapterKind: "openai_chat_completions_compatible",
      provider: "opaque-compatible-connection",
      reasoningModes: ["standard", "pro"],
      supportsReasoning: true,
      supportsReasoningMode: true
    });
    expect(chatWithoutModeMapping.reasoningMode).toBeUndefined();
    expect(chatWithModeMapping.reasoningMode).toMatchObject({
      options: ["standard", "pro"],
      supported: true
    });
  });

  it("publishes GPT-5.6 and the new GPT-6 tiers with their exact limits and reasoning controls", () => {
    const models = defaultProviderModels.filter(
      (entry) => entry.provider === "openai" &&
        (entry.modelId.startsWith("gpt-5.6-") || ["gpt-6-sol", "gpt-6-luna"].includes(entry.modelId))
    );

    expect(models.map((model) => model.modelId)).toEqual([
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna"
    ]);
    for (const model of models) {
      expect(model).toMatchObject({
        contextWindow: 1_050_000,
        defaultParams: {
          maxOutputTokens: 65_536,
          reasoning: {
            effort: "medium",
            mode: "standard"
          }
        },
        inputTokenPriceUsdPerMillion: expect.any(Number),
        outputTokenPriceUsdPerMillion: expect.any(Number),
        parameterControls: {
          maxOutputTokens: {
            defaultValue: 65_536,
            maxValue: 128_000
          },
          reasoningEffort: {
            defaultValue: "medium",
            options: ["none", "low", "medium", "high", "xhigh", "max"],
            supported: true
          },
          reasoningMode: {
            defaultValue: "standard",
            options: ["standard", "pro"],
            supported: true
          }
        }
      });
    }

    const gpt55 = defaultProviderModels.find(
      (entry) => entry.provider === "openai" && entry.modelId === "gpt-5.5"
    );
    expect(gpt55?.parameterControls.reasoningEffort.options).not.toContain("max");
    expect(gpt55?.parameterControls.reasoningMode).toBeUndefined();
  });

  it("offers no Pro on a codex-lb row unless its administrator configured the model's modes", () => {
    // codex-lb rows are saved by setup with reasoning on and no listed levels or modes;
    // the native OpenAI template for the same model id is never their template.
    const codexLb = {
      adapterKind: "openai_responses_compatible" as const,
      defaultParams: { reasoning: { effort: "medium" } },
      providerFamily: "openai_compatible",
      supportsReasoning: true,
      supportsReasoningMode: true,
      supportsStreaming: true
    };
    for (const upstreamModelId of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-astra", "gpt-6-sol"]) {
      const controls = resolveProviderModelParameterControls({ ...codexLb, upstreamModelId });
      expect(controls.reasoningEffort.supported).toBe(true);
      expect(controls.reasoningMode).toBeUndefined();
    }
    expect(resolveProviderModelParameterControls({
      ...codexLb,
      defaultReasoningMode: "standard",
      reasoningModes: ["standard", "pro"],
      upstreamModelId: "gpt-6.1-sol"
    }).reasoningMode).toEqual({ defaultValue: "standard", options: ["standard", "pro"], supported: true });
  });

  it("publishes current Claude 5 and native Gemini defaults as reviewed models", () => {
    const claudeModels = defaultProviderModels.filter(
      ({ provider }) => provider === "anthropic"
    ).filter(({ modelId }) => modelId !== "claude-opus-4-8");
    expect(claudeModels.map(({ modelId }) => modelId)).toEqual([
      "claude-fable-5-2",
      "claude-fable-5-1",
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-opus-5",
      "claude-sonnet-5"
    ]);
    for (const model of claudeModels) {
      expect(model).toMatchObject({
        adapterKind: "anthropic_messages",
        capabilities: { nativeSearch: true },
        contextWindow: 1_000_000,
        defaultParams: {
          maxTokens: 65_536,
          thinking: { enabled: true, type: "adaptive" }
        },
        parameterControls: {
          maxOutputTokens: { defaultValue: 65_536, maxValue: 128_000 },
          temperature: { supported: false }
        }
      });
    }

    const geminiModels = defaultProviderModels.filter(({ provider }) => provider === "gemini");
    expect(geminiModels.map(({ modelId }) => modelId)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-4-argon",
      "gemini-helium",
      "gemini-4-hydrogen",
      "gemini-3.8-flash",
      "gemini-3.6-flash",
      "gemini-3.5-flash",
      "gemini-3.5-flash-lite",
      "gemini-3.1-pro-preview"
    ]);
    for (const model of geminiModels) {
      expect(model).toMatchObject({
        adapterKind: "gemini_interactions_native",
        contextWindow: 1_000_000,
        parameterControls: {
          maxOutputTokens: { defaultValue: 65_536, maxValue: 65_536 },
          temperature: { supported: false }
        },
        providerFamily: "gemini"
      });
      expect(buildCatalogModel(model, noSearch).defaultParams).not.toHaveProperty(
        "temperature"
      );
      // Hosted Google Search never coexists with the tools every chat has;
      // the source reaches Gemini through its client route once one exists.
      expect(availableSearchStrategiesForModel(model, defaultSearchStrategies)).not.toContain(
        "gemini-google-search"
      );
    }
  });

  it.each(["openai/gpt-6-sol", "openai/gpt-6-sol-pro", "openai/gpt-6-luna", "openai/gpt-6-luna-pro",
    "openai/gpt-6.1-sol", "openai/gpt-6.1-sol-pro", "openai/gpt-6.1-terra", "openai/gpt-6.2-astra", "openai/gpt-6.2-sol",
    "openai/gpt-6.3-astra"])(
    "keeps %s on the OpenRouter contract without unsupported temperature or native modes", (modelId) => {
      const model = defaultProviderModels.find((entry) => entry.modelId === modelId)!;
      const catalog = buildCatalogModel(model, noSearch);
      expect(model.adapterKind).toBe("openrouter_chat_completions");
      expect(model.contextWindow).toBe(1_050_000);
      expect(model.parameterControls.maxOutputTokens.maxValue).toBe(128_000);
      expect(model.parameterControls.reasoningMode).toBeUndefined();
      expect(model.parameterControls.temperature.supported).toBe(false);
      expect(model.defaultParams).not.toHaveProperty("temperature");
      expect(catalog.defaultParams).not.toHaveProperty("temperature");
      expect(catalog.capabilities.background).toBe(false);
      expect(catalog.capabilities.streaming).toBe(true);
      expect(catalog.capabilities.toolCalling).toBe(true);
    }
  );

  it.each(["gpt-6.1-sol", "openai/gpt-6.1-sol", "openai/gpt-6.1-sol-pro",
    "gpt-6.2-astra", "gpt-6.2-sol", "openai/gpt-6.2-astra", "openai/gpt-6.2-sol", "gpt-6.3-astra", "openai/gpt-6.3-astra"])(
    "offers only the reasoning efforts the API accepts, never none, for %s", (modelId) => {
      const model = defaultProviderModels.find((entry) => entry.modelId === modelId)!;
      expect(model.parameterControls.reasoningEffort).toEqual({
        defaultValue: "medium", options: ["low", "medium", "high", "xhigh", "max"], supported: true
      });
      expect(model.parameterControls.maxOutputTokens.maxValue).toBe(128_000);
    }
  );

  it.each(["gpt-6.1-terra", "openai/gpt-6.1-terra"])(
    "offers GPT-6.1 Terra every reasoning effort the API accepts, none included, for %s", (modelId) => {
      const model = defaultProviderModels.find((entry) => entry.modelId === modelId)!;
      expect(model.parameterControls.reasoningEffort).toEqual({
        defaultValue: "medium", options: ["none", "low", "medium", "high", "xhigh", "max"], supported: true
      });
      expect(model.contextWindow).toBe(1_050_000);
      expect(model.parameterControls.maxOutputTokens.maxValue).toBe(128_000);
    }
  );

  it.each([
    ["claude-opus-5-6", false], ["claude-sonnet-5-6", false], ["anthropic/claude-opus-5.6", false], ["anthropic/claude-sonnet-5.6", false],
    ["claude-sonnet-5-5", false], ["claude-haiku-5-5", undefined], ["claude-fable-5-2", false],
    ["anthropic/claude-sonnet-5.5", false], ["anthropic/claude-haiku-5.5", undefined], ["anthropic/claude-fable-5.2", false]
  ] as const)("declares forced tool choice for %s as the API documents it", (modelId, forced) => {
    const model = defaultProviderModels.find((entry) => entry.modelId === modelId)!;
    expect(model.capabilities.nativeForcedToolChoice).toBe(forced);
    expect(model.parameterControls.temperature.supported).toBe(false);
    expect(model.parameterControls.reasoningEffort.options).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("distinguishes native PDF input from extracted PDF text in the catalog", () => {
    const openAI = defaultProviderModels.find((entry) => entry.provider === "openai" && entry.modelId === "gpt-5.5");
    const anthropic = defaultProviderModels.find((entry) => entry.provider === "anthropic");
    const openRouterClaude = defaultProviderModels.find((entry) => entry.modelId === "anthropic/claude-opus-4.8");
    const openRouterGemini = defaultProviderModels.find((entry) => entry.modelId === "google/gemini-3.5-flash");

    expect(buildCatalogModel(openAI!, noSearch).capabilities.documentInputMode).toBe("native_pdf");
    expect(buildCatalogModel(anthropic!, noSearch).capabilities.documentInputMode).toBe("native_pdf");
    expect(buildCatalogModel(openRouterClaude!, noSearch).capabilities.documentInputMode).toBe("native_pdf");
    expect(buildCatalogModel(openRouterGemini!, noSearch).capabilities.documentInputMode).toBe(
      "pdf_text_extraction"
    );
  });

  it("offers first-party Anthropic answers no hosted Anthropic Search, only client routes", () => {
    const model = defaultProviderModels.find((entry) => entry.provider === "anthropic");

    expect(model).toBeDefined();
    expect(availableSearchStrategiesForModel(model!, defaultSearchStrategies).sort()).toEqual([
      "search-disabled"
    ]);
  });

  it("routes Anthropic Search through its query-only route for every model, its own provider's included", () => {
    const template = defaultSearchStrategies.find(
      ({ strategyId }) => strategyId === "anthropic-web-search"
    );
    expect(template).toBeDefined();
    const anthropicSearch = {
      ...template!,
      routes: [
        ...template!.routes,
        {
          adapterKind: "provider_model_client" as const,
          config: { queryMaxCharacters: 500, timeoutMs: 300_000 },
          credentialMode: "provider_model" as const,
          executionModes: ["all_selected", "model_choice"] as const,
          kind: "provider_model_web_search" as const,
          physicalStrategyId: "anthropic-web-search-client",
          protocol: "anthropic_web_search" as const,
          providerModelId: "anthropic-search-model",
          revisionId: "anthropic-search-client-revision",
          searchStrategyRowId: "system-anthropic-web-search-client"
        }
      ]
    };
    const anthropic = defaultProviderModels.find(
      (entry) => entry.provider === "anthropic" && entry.modelId === "claude-opus-5"
    );
    const openAI = defaultProviderModels.find(
      (entry) => entry.provider === "openai" && entry.modelId === "gpt-5.5"
    );
    expect(anthropic).toBeDefined();
    expect(openAI).toBeDefined();

    expect(resolveSearchRouteForModel(anthropic!, anthropicSearch)?.adapterKind).toBe(
      "provider_model_client"
    );
    expect(resolveSearchRouteForModel(openAI!, anthropicSearch)).toMatchObject({
      adapterKind: "provider_model_client",
      protocol: "anthropic_web_search",
      providerModelId: "anthropic-search-model"
    });
    expect(resolveSearchRouteForModel({
      ...openAI!,
      capabilities: { ...openAI!.capabilities, toolCalling: false }
    }, anthropicSearch)).toBeNull();
  });

  it("offers one logical OpenAI Search through its query-only route to tool-capable models", () => {
    const openAISearch = {
      description: "Query-only OpenAI web search.",
      displayName: "OpenAI Search",
      kind: "web_search" as const,
      routes: [{
        adapterKind: "provider_model_client" as const,
        config: { queryMaxCharacters: 500, timeoutMs: 300_000 },
        credentialMode: "provider_model" as const,
        executionModes: ["all_selected", "model_choice"] as const,
        kind: "provider_model_web_search" as const,
        physicalStrategyId: "openai-provider-web-search",
        protocol: "openai_responses_web_search" as const,
        providerModelId: "technical-openai-search-model",
        revisionId: "openai-search-revision",
        searchStrategyRowId: "integration-openai-search"
      }],
      sourceConnectionId: "openai",
      strategyId: "openai-native-web-search"
    };
    const anthropic = defaultProviderModels.find(
      (entry) => entry.provider === "anthropic" && entry.modelId === "claude-opus-5"
    );
    const gemini = defaultProviderModels.find(
      (entry) => entry.provider === "gemini" && entry.modelId === "gemini-3.6-flash"
    );
    expect(anthropic).toBeDefined();
    expect(gemini).toBeDefined();

    expect(availableSearchStrategiesForModel(anthropic!, [openAISearch])).toEqual([
      "openai-native-web-search"
    ]);
    expect(availableSearchStrategiesForModel(gemini!, [openAISearch])).toEqual([
      "openai-native-web-search"
    ]);
    expect(availableSearchStrategiesForModel({
      ...defaultProviderModels.find(
        (entry) => entry.provider === "openai" && entry.modelId === "gpt-5.5"
      )!,
      modelId: openAISearch.routes[0]!.providerModelId!
    }, [openAISearch])).toEqual([
      "openai-native-web-search"
    ]);
    expect(availableSearchStrategiesForModel({
      ...anthropic!,
      capabilities: { ...anthropic!.capabilities, toolCalling: false }
    }, [openAISearch])).toEqual([]);
    expect(availableSearchStrategiesForModel(anthropic!, [
      defaultSearchStrategies.find(({ strategyId }) =>
        strategyId === "openai-native-web-search")!
    ])).toEqual([]);
  });

  it("lists the one virtual Search source for a model that can search, as admission binds it", () => {
    const claude = defaultProviderModels.find((entry) => entry.modelId === "anthropic/claude-opus-4.8")!;
    const gpt = { ...defaultProviderModels.find((entry) => entry.provider === "openai" && entry.capabilities.nativeSearch)!,
      provider: "connection-openai" };
    const engine: CatalogSearchAvailability = { engine: { protocol: "deepseek_search_api", usable: true }, entitled: true,
      inAnswerConnectionIds: ["connection-openai"] };

    // Without native web search, Claude searches with the installation's engine.
    expect(buildCatalogModel(claude, engine)).toMatchObject({
      capabilities: { nativeWebSearch: false },
      searchOptionCompatibility: { [WEB_SEARCH_OPTION_ID]: { clientToolCompatible: true } },
      searchStrategyIds: [WEB_SEARCH_OPTION_ID],
      webSearch: "engine"
    });
    // GPT with verified hosted search searches in its own answer on a connection with hosted search.
    expect(buildCatalogModel(gpt, engine).webSearch).toBe("in_answer");
    expect(buildCatalogModel(gpt, { ...engine, inAnswerConnectionIds: [] }).webSearch).toBe("engine");
    // With the engine out of reach only in-answer search is left, and a user without a grant has none.
    expect(buildCatalogModel(gpt, { ...engine, engine: { protocol: "deepseek_search_api", usable: false } }).webSearch).toBe("in_answer");
    expect(buildCatalogModel(claude, { ...engine, engine: null })).toMatchObject({ searchStrategyIds: [], webSearch: null });
    expect(buildCatalogModel(gpt, { ...engine, entitled: false })).toMatchObject({ searchStrategyIds: [], webSearch: null });
    expect(catalogModelWebSearch(claude, { ...engine, engine: { protocol: "openrouter_web_search", usable: true } }))
      .toBe("engine");
  });

  it("projects only UI-safe defaults and search metadata into the ordinary catalog", () => {
    const template = defaultProviderModels.find(
      (entry) => entry.modelId === "anthropic/claude-opus-4.8"
    );
    expect(template).toBeDefined();

    const model = buildCatalogModel(
      {
        ...template!,
        defaultParams: {
          authorization: "Bearer admin-secret",
          provider: {
            order: ["private-route"],
            token: "admin-secret"
          },
          secretExtension: { value: "admin-secret" },
          verbosity: "high"
        }
      },
      noSearch
    );

    expect(model.defaultParams).toEqual({
      maxTokens: 65_536,
      reasoning: { effort: "high" },
      stream: true,
      verbosity: "high"
    });
    expect(JSON.stringify(model)).not.toContain("admin-secret");
    expect(model).not.toHaveProperty("routeProviderPreferences");

    const strategyTemplate = defaultSearchStrategies.find(
      ({ strategyId }) => strategyId === "openai-native-web-search"
    );
    expect(strategyTemplate).toBeDefined();
    const strategy = toCatalogSearchStrategy(strategyTemplate!);
    expect(strategy).toEqual({
      description: "Web evidence from OpenAI Search.",
      displayName: "OpenAI Search",
      kind: "web_search",
      strategyId: "openai-native-web-search"
    });
    expect(strategy).not.toHaveProperty("config");
    expect(strategy).not.toHaveProperty("providerModelId");
  });

  it("keeps OpenRouter Gemini reasoning options on the model entry", () => {
    const flash = defaultProviderModels.find((entry) => entry.modelId === "google/gemini-3.5-flash");
    const pro = defaultProviderModels.find((entry) => entry.modelId === "~google/gemini-pro-latest");

    expect(flash?.parameterControls.reasoningEffort).toMatchObject({
      defaultValue: "medium",
      options: ["none", "minimal", "low", "medium", "high"],
      supported: true
    });
    expect(pro?.parameterControls.reasoningEffort).toMatchObject({
      defaultValue: "high",
      options: ["none", "minimal", "low", "medium", "high"],
      supported: true
    });
    expect(buildCatalogModel(flash!, noSearch).capabilities.background).toBe(false);
  });

  it.each(["gemini-3.8-flash", "google/gemini-3.8-flash", "gemini-4-argon", "google/gemini-4-argon",
    "gemini-4-carbon", "google/gemini-4-carbon"])(
    "offers only the supported thinking levels for %s while retaining medium by default", (modelId) => {
      const model = defaultProviderModels.find((entry) => entry.modelId === modelId)!;
      expect(model.parameterControls.reasoningEffort).toEqual({
        defaultValue: "medium", options: ["low", "medium", "high"], supported: true
      });
      expect(model.defaultParams.reasoning).toMatchObject({ effort: "medium" });
    }
  );

  it.each(["gemini-4-hydrogen", "google/gemini-4-hydrogen", "gemini-4-neon", "google/gemini-4-neon"])(
    "offers its xhigh level, never minimal, and keeps medium by default for %s", (modelId) => {
      const model = defaultProviderModels.find((entry) => entry.modelId === modelId)!;
      expect(model.parameterControls.reasoningEffort).toEqual({
        defaultValue: "medium", options: ["low", "medium", "high", "xhigh"], supported: true
      });
      expect(model.defaultParams.reasoning).toMatchObject({ effort: "medium" });
      expect(model.parameterControls.maxOutputTokens.maxValue).toBe(65_536);
      expect(model.contextWindow).toBe(1_000_000);
    }
  );

  it.each(["gemini-helium", "google/gemini-helium"])(
    "offers Gemini Helium all five thinking levels, minimal and xhigh included, and keeps medium by default for %s",
    (modelId) => {
      const model = defaultProviderModels.find((entry) => entry.modelId === modelId)!;
      expect(model.parameterControls.reasoningEffort).toEqual({
        defaultValue: "medium", options: ["minimal", "low", "medium", "high", "xhigh"], supported: true
      });
      expect(model.defaultParams.reasoning).toMatchObject({ effort: "medium" });
      expect(model.parameterControls.maxOutputTokens.maxValue).toBe(65_536);
      expect(model.contextWindow).toBe(1_000_000);
    }
  );

  it.each(["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite"])(
    "retains minimal thinking for %s", (modelId) => {
      const model = defaultProviderModels.find((entry) => entry.modelId === modelId)!;
      expect(model.parameterControls.reasoningEffort.options).toContain("minimal");
    }
  );
});
