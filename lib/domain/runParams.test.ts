import { describe, expect, it } from "vitest";
import { defaultProviderModels, fallbackParameterControls } from "./catalog";
import {
  invalidRunParamsError,
  reasoningModeNotAvailableError,
  resolveAcceptedRunReasoningEffort,
  validateRunParams
} from "./runParams";

function openAiControls(modelId: string) {
  const model = defaultProviderModels.find(
    (entry) => entry.provider === "openai" && entry.modelId === modelId
  );
  if (!model) {
    throw new Error(`missing test model: ${modelId}`);
  }
  return model.parameterControls;
}

function modelControls(provider: string, modelId: string) {
  const model = defaultProviderModels.find(
    (entry) => entry.provider === provider && entry.modelId === modelId
  );
  if (!model) {
    throw new Error(`missing test model: ${provider}/${modelId}`);
  }
  return model.parameterControls;
}

describe("run parameter validation", () => {
  it("canonicalizes every accepted max-output-token alias", () => {
    const cases = [
      {
        aliases: ["maxOutputTokens", "maxTokens", "max_output_tokens", "max_tokens"],
        modelId: "fake-qsa",
        provider: "fake"
      },
      {
        aliases: ["maxOutputTokens", "maxTokens", "max_output_tokens", "max_tokens", "max_completion_tokens"],
        modelId: "gpt-5.5",
        provider: "openai"
      },
      {
        aliases: ["maxOutputTokens", "maxTokens", "max_output_tokens", "max_tokens"],
        modelId: "claude-opus-4-8",
        provider: "anthropic"
      },
      {
        aliases: ["maxOutputTokens", "maxTokens", "max_output_tokens", "max_tokens", "max_completion_tokens"],
        modelId: "gemini-3.6-flash",
        provider: "gemini"
      },
      {
        aliases: ["maxOutputTokens", "maxTokens", "max_output_tokens", "max_tokens", "max_completion_tokens"],
        modelId: "anthropic/claude-opus-4.8",
        provider: "openrouter"
      }
    ];

    for (const testCase of cases) {
      for (const alias of testCase.aliases) {
        expect(
          validateRunParams({
            controls: modelControls(testCase.provider, testCase.modelId),
            params: { [alias]: 2048 },
            provider: testCase.provider
          })
        ).toEqual({
          ok: true,
          params: { maxOutputTokens: 2048 }
        });
      }
    }
  });

  it("accepts Pro mode and max effort for GPT-5.6", () => {
    const params = {
      reasoning: {
        effort: "max",
        mode: "pro",
        summary: "auto"
      }
    };

    expect(
      validateRunParams({
        controls: openAiControls("gpt-5.6-sol"),
        params,
        provider: "openai"
      })
    ).toEqual({ ok: true, params });
  });

  it("rejects GPT-5.6-only reasoning controls for GPT-5.5", () => {
    expect(
      validateRunParams({
        controls: openAiControls("gpt-5.5"),
        params: { reasoning: { effort: "max", summary: "auto" } },
        provider: "openai"
      })
    ).toEqual({ code: invalidRunParamsError, ok: false });
    expect(
      validateRunParams({
        controls: openAiControls("gpt-5.5"),
        params: { reasoning: { effort: "medium", mode: "pro", summary: "auto" } },
        provider: "openai"
      })
    ).toEqual({ code: reasoningModeNotAvailableError, ok: false });
  });

  it("refuses GPT-6.3 Astra's unsupported Pro mode before dispatch and sends no mode for standard, while GPT-6.2 Astra keeps Pro", () => {
    const controls = openAiControls("gpt-6.3-astra");
    expect(controls.reasoningMode).toBeUndefined();
    expect(validateRunParams({ controls, params: { reasoning: { effort: "medium", mode: "pro", summary: "auto" } }, provider: "openai" }))
      .toEqual({ code: reasoningModeNotAvailableError, ok: false });
    expect(validateRunParams({ controls, params: { reasoning: { effort: "max", mode: "standard", summary: "auto" } }, provider: "openai" }))
      .toEqual({ ok: true, params: { reasoning: { effort: "max", summary: "auto" } } });
    const astra = defaultProviderModels.find((entry) => entry.provider === "openai" && entry.modelId === "gpt-6.3-astra")!;
    expect(astra.defaultParams.reasoning).not.toHaveProperty("mode");
    expect(validateRunParams({ controls: openAiControls("gpt-6.2-astra"),
      params: { reasoning: { effort: "medium", mode: "pro", summary: "auto" } }, provider: "openai" }))
      .toEqual({ ok: true, params: { reasoning: { effort: "medium", mode: "pro", summary: "auto" } } });
  });

  it("refuses a reasoning mode a codex-lb row does not offer by name, accepts a neutral standard as no mode", () => {
    const controls = fallbackParameterControls({
      adapterKind: "openai_responses_compatible",
      defaultParams: { reasoning: { effort: "medium" } },
      provider: "openai_compatible",
      supportsReasoning: true,
      supportsReasoningMode: true,
      upstreamModelId: "gpt-6.1-sol"
    });
    for (const mode of ["pro", "max", ""]) {
      expect(validateRunParams({
        controls,
        params: { reasoning: { effort: "medium", mode } },
        provider: "openai"
      })).toMatchObject({ ok: false });
    }
    expect(validateRunParams({
      controls,
      params: { reasoning: { effort: "medium", mode: "pro" } },
      provider: "openai"
    })).toEqual({ code: reasoningModeNotAvailableError, ok: false });
    const params = { reasoning: { effort: "medium" } };
    expect(validateRunParams({ controls, params, provider: "openai" })).toEqual({ ok: true, params });
    // A tab opened before the model stopped offering modes, or a saved "standard", sends what no mode means.
    expect(validateRunParams({ controls, params: { reasoning: { effort: "medium", mode: "standard" } }, provider: "openai" }))
      .toEqual({ ok: true, params });
    expect(validateRunParams({ controls, params: { reasoning: { mode: "standard" } }, provider: "openai" }))
      .toEqual({ ok: true, params: {} });
    expect(validateRunParams({
      controls: fallbackParameterControls({
        adapterKind: "openai_responses_compatible",
        provider: "openai_compatible",
        reasoningModes: ["standard", "pro"],
        supportsReasoning: true,
        supportsReasoningMode: true
      }),
      params: { reasoning: { effort: "medium", mode: "pro" } },
      provider: "openai"
    })).toMatchObject({ ok: true });
  });

  it("accepts reviewed Gemini reasoning and rejects unsupported sampling params", () => {
    const controls = modelControls("gemini", "gemini-3.6-flash");
    expect(validateRunParams({
      controls,
      params: {
        maxTokens: 64,
        reasoning: { effort: "high" },
        stream: false
      },
      provider: "gemini"
    })).toEqual({
      ok: true,
      params: {
        maxOutputTokens: 64,
        reasoning: { effort: "high" },
        stream: false
      }
    });
    expect(validateRunParams({
      controls,
      params: { temperature: 0.2 },
      provider: "gemini"
    })).toEqual({ code: invalidRunParamsError, ok: false });
  });

  it("accepts only canonical bounded ordinary tool-search controls", () => {
    // A technical search model's bounded controls.
    const searchControls = {
      maxOutputTokens: { defaultValue: 8192, maxValue: 8192 },
      temperature: { defaultValue: 1, maxValue: 2, minValue: 0, supported: true }
    };

    expect(
      validateRunParams({
        controls: openAiControls("gpt-5.5"),
        params: {
          search: {
            maxOutputTokens: 2048,
            temperature: 0.25
          }
        },
        provider: "openai",
        searchControls
      })
    ).toEqual({
      ok: true,
      params: {
        search: {
          maxOutputTokens: 2048,
          temperature: 0.25
        }
      }
    });

    for (const search of [
      { maxTokens: 2048 },
      { max_output_tokens: 2048 },
      { max_completion_tokens: 2048 },
      { maxOutputTokens: 8193 },
      { maxOutputTokens: 1024, unknown: true },
      { provider: { data_collection: "allow" } },
      { reasoning: { exclude: false } }
    ]) {
      expect(
        validateRunParams({
          controls: openAiControls("gpt-5.5"),
          params: { search },
          provider: "openai",
          searchControls
        })
      ).toEqual({ code: invalidRunParamsError, ok: false });
    }
  });

  it("rejects nested search controls when the selected strategy has no tool-search policy", () => {
    expect(
      validateRunParams({
        controls: openAiControls("gpt-5.5"),
        params: { search: {} },
        provider: "openai"
      })
    ).toEqual({ code: invalidRunParamsError, ok: false });
  });

  it("freezes the accepted reasoning control independently of provider dialect", () => {
    const openAi = openAiControls("gpt-5.5");
    expect(resolveAcceptedRunReasoningEffort({
      controls: openAi,
      params: { reasoning: { effort: "high" } },
      provider: "openai"
    })).toEqual({ ok: true, reasoningEffort: "high" });

    const anthropic = modelControls("anthropic", "claude-opus-4-8");
    expect(resolveAcceptedRunReasoningEffort({
      controls: anthropic,
      params: { outputConfig: { effort: "medium" } },
      provider: "anthropic"
    })).toEqual({ ok: true, reasoningEffort: "medium" });

    const openRouter = modelControls("openrouter", "anthropic/claude-opus-4.8");
    expect(resolveAcceptedRunReasoningEffort({
      controls: openRouter,
      params: {
        reasoning: { effort: "low", enabled: true },
        verbosity: "high"
      },
      provider: "openrouter"
    })).toEqual({ ok: true, reasoningEffort: "high" });
  });

  it("rejects conflicting accepted Anthropic effort aliases", () => {
    expect(resolveAcceptedRunReasoningEffort({
      controls: modelControls("anthropic", "claude-opus-4-8"),
      params: {
        output_config: { effort: "low" },
        outputConfig: { effort: "high" }
      },
      provider: "anthropic"
    })).toEqual({ code: invalidRunParamsError, ok: false });
  });
});
