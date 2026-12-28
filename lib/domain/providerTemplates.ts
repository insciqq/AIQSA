export const providerTemplateIds = Object.freeze({
  anthropicConnection: "00000000-0000-4000-8000-000000001103",
  deepSeekConnection: "00000000-0000-4000-8000-000000001106",
  fakeConnection: "00000000-0000-4000-8000-000000001101",
  fakeModel: "00000000-0000-4000-8000-000000001201",
  geminiConnection: "00000000-0000-4000-8000-000000001105",
  openAiConnection: "00000000-0000-4000-8000-000000001102",
  openRouterConnection: "00000000-0000-4000-8000-000000001104"
});

const providerFamilyTemplateConnectionIds: ReadonlySet<string> = new Set([
  providerTemplateIds.anthropicConnection,
  providerTemplateIds.deepSeekConnection,
  providerTemplateIds.geminiConnection,
  providerTemplateIds.openAiConnection,
  providerTemplateIds.openRouterConnection
]);

/**
 * Bootstrap creates one built-in connection row per provider family, so that
 * the family's setup has a fixed identity. Until it is set up (no key, never
 * activated) that row is a placeholder, not a connection: lists leave it out,
 * it neither counts as connected nor takes its name, and the family's first
 * Add provider configures it. A key or an activation makes it an ordinary
 * connection, so existing installations keep every row they set up.
 */
export function isUnconfiguredProviderTemplate(connection: Readonly<{
  activeVersion: number;
  credentials: readonly unknown[];
  id: string;
}>): boolean {
  return providerFamilyTemplateConnectionIds.has(connection.id) &&
    connection.activeVersion === 0 && connection.credentials.length === 0;
}

/** Never reuse an id: `…001210` was Perplexity Sonar Pro Search (retired 2026-11-26), whose rows installations keep. */
export const providerModelTemplateIds = Object.freeze({
  "openai:gpt-6-sol": "00000000-0000-4000-8000-000000001246",
  "openai:gpt-6-luna": "00000000-0000-4000-8000-000000001247",
  "anthropic:claude-opus-5-5": "00000000-0000-4000-8000-000000001248",
  "openrouter:openai/gpt-6-sol": "00000000-0000-4000-8000-000000001249",
  "openrouter:openai/gpt-6-luna": "00000000-0000-4000-8000-000000001250",
  "openrouter:openai/gpt-6-sol-pro": "00000000-0000-4000-8000-000000001251",
  "openrouter:openai/gpt-6-luna-pro": "00000000-0000-4000-8000-000000001252",
  "openrouter:anthropic/claude-opus-5.5": "00000000-0000-4000-8000-000000001253",
  "openai:gpt-6.1-sol": "00000000-0000-4000-8000-000000001254",
  "gemini:gemini-4-argon": "00000000-0000-4000-8000-000000001255",
  "anthropic:claude-sonnet-5-5": "00000000-0000-4000-8000-000000001256",
  "anthropic:claude-haiku-5-5": "00000000-0000-4000-8000-000000001257",
  "openrouter:openai/gpt-6.1-sol": "00000000-0000-4000-8000-000000001258",
  "openrouter:openai/gpt-6.1-sol-pro": "00000000-0000-4000-8000-000000001259",
  "openrouter:google/gemini-4-argon": "00000000-0000-4000-8000-000000001260",
  "openrouter:anthropic/claude-sonnet-5.5": "00000000-0000-4000-8000-000000001261",
  "openrouter:anthropic/claude-haiku-5.5": "00000000-0000-4000-8000-000000001262",
  "openrouter:deepseek/deepseek-v4.1-flash-1017": "00000000-0000-4000-8000-000000001263",
  "gemini:gemini-4-carbon": "00000000-0000-4000-8000-000000001264",
  "gemini:gemini-4-hydrogen": "00000000-0000-4000-8000-000000001265",
  "openrouter:google/gemini-4-carbon": "00000000-0000-4000-8000-000000001266",
  "openrouter:google/gemini-4-hydrogen": "00000000-0000-4000-8000-000000001267",
  "gemini:gemini-nano-banana-2.1": "00000000-0000-4000-8000-000000001268",
  "openrouter:google/gemini-nano-banana-2.1": "00000000-0000-4000-8000-000000001269",
  "openai:gpt-6.2-astra": "00000000-0000-4000-8000-000000001270",
  "openai:gpt-6.2-sol": "00000000-0000-4000-8000-000000001271",
  "anthropic:claude-fable-5-2": "00000000-0000-4000-8000-000000001272",
  "gemini:gemini-4-neon": "00000000-0000-4000-8000-000000001273",
  "openrouter:openai/gpt-6.2-astra": "00000000-0000-4000-8000-000000001274",
  "openrouter:openai/gpt-6.2-sol": "00000000-0000-4000-8000-000000001275",
  "openrouter:anthropic/claude-fable-5.2": "00000000-0000-4000-8000-000000001276",
  "openrouter:google/gemini-4-neon": "00000000-0000-4000-8000-000000001277",
  "openai:gpt-6.1-terra": "00000000-0000-4000-8000-000000001278",
  "openrouter:openai/gpt-6.1-terra": "00000000-0000-4000-8000-000000001279",
  "openai:gpt-image-2.6-sunburst": "00000000-0000-4000-8000-000000001280",
  "openai:gpt-image-2.6-flare": "00000000-0000-4000-8000-000000001281",
  "openai:gpt-image-2.5-sunburst": "00000000-0000-4000-8000-000000001282",
  "openai:gpt-image-2.5-flare": "00000000-0000-4000-8000-000000001283",
  "openrouter:openai/gpt-image-2.6-sunburst": "00000000-0000-4000-8000-000000001284",
  "openrouter:openai/gpt-image-2.6-flare": "00000000-0000-4000-8000-000000001285",
  "openai:gpt-6.3-astra": "00000000-0000-4000-8000-000000001286",
  "openrouter:openai/gpt-6.3-astra": "00000000-0000-4000-8000-000000001287",
  "gemini:gemini-nano-banana-3": "00000000-0000-4000-8000-000000001288",
  "openrouter:google/gemini-nano-banana-3": "00000000-0000-4000-8000-000000001289",
  "gemini:gemini-helium": "00000000-0000-4000-8000-000000001290",
  "openrouter:google/gemini-helium": "00000000-0000-4000-8000-000000001291",
  "anthropic:claude-opus-5-6": "00000000-0000-4000-8000-000000001292",
  "anthropic:claude-sonnet-5-6": "00000000-0000-4000-8000-000000001293",
  "openrouter:anthropic/claude-opus-5.6": "00000000-0000-4000-8000-000000001294",
  "openrouter:anthropic/claude-sonnet-5.6": "00000000-0000-4000-8000-000000001295",
  "openrouter:deepseek/deepseek-v4.1-flash-1214": "00000000-0000-4000-8000-000000001296",
  "openrouter:typesafe/jev-1.13": "00000000-0000-4000-8000-000000001245",
  "deepseek:deepseek-flash": "00000000-0000-4000-8000-000000001235",
  "openrouter:deepseek/deepseek-v4.1-flash": "00000000-0000-4000-8000-000000001236",
  "openai:gpt-image-2": "00000000-0000-4000-8000-000000001232",
  "gemini:gemini-3.1-flash-image": "00000000-0000-4000-8000-000000001233",
  "gemini:gemini-3.1-flash-lite-image": "00000000-0000-4000-8000-000000001237",
  "gemini:gemini-3-pro-image": "00000000-0000-4000-8000-000000001238",
  "gemini:gemini-2.5-flash-image": "00000000-0000-4000-8000-000000001239",
  "openrouter:google/gemini-3.1-flash-image": "00000000-0000-4000-8000-000000001234",
  "openrouter:google/gemini-3.1-flash-lite-image": "00000000-0000-4000-8000-000000001240",
  "openrouter:google/gemini-3-pro-image": "00000000-0000-4000-8000-000000001241",
  "openrouter:google/gemini-2.5-flash-image": "00000000-0000-4000-8000-000000001242",
  "openrouter:openai/gpt-image-2.5-sunburst": "00000000-0000-4000-8000-000000001243",
  "openrouter:openai/gpt-image-2.5-flare": "00000000-0000-4000-8000-000000001244",
  "anthropic:claude-fable-5-1": "00000000-0000-4000-8000-000000001224",
  "anthropic:claude-opus-5": "00000000-0000-4000-8000-000000001211",
  "anthropic:claude-opus-4-8": "00000000-0000-4000-8000-000000001206",
  "anthropic:claude-sonnet-5": "00000000-0000-4000-8000-000000001212",
  "deepseek:deepseek-v4-flash": "00000000-0000-4000-8000-000000001220",
  "deepseek:deepseek-v4-pro": "00000000-0000-4000-8000-000000001221",
  "deepseek:deepseek-v4-flash-vision-exp": "00000000-0000-4000-8000-000000001222",
  "fake:fake-qsa": providerTemplateIds.fakeModel,
  "gemini:gemini-3.1-pro-preview": "00000000-0000-4000-8000-000000001216",
  "gemini:gemini-3.5-flash": "00000000-0000-4000-8000-000000001214",
  "gemini:gemini-3.5-flash-lite": "00000000-0000-4000-8000-000000001215",
  "gemini:gemini-3.6-flash": "00000000-0000-4000-8000-000000001213",
  "gemini:gemini-3.8-flash": "00000000-0000-4000-8000-000000001225",
  "openai:gpt-6-astra": "00000000-0000-4000-8000-000000001223",
  "openai:gpt-5.5": "00000000-0000-4000-8000-000000001202",
  "openai:gpt-5.6-luna": "00000000-0000-4000-8000-000000001205",
  "openai:gpt-5.6-sol": "00000000-0000-4000-8000-000000001203",
  "openai:gpt-5.6-terra": "00000000-0000-4000-8000-000000001204",
  "openrouter:anthropic/claude-opus-4.8": "00000000-0000-4000-8000-000000001207",
  "openrouter:deepseek/deepseek-v4-pro-0813": "00000000-0000-4000-8000-000000001226",
  "openrouter:anthropic/claude-opus-5": "00000000-0000-4000-8000-000000001227",
  "openrouter:anthropic/claude-fable-5.1": "00000000-0000-4000-8000-000000001228",
  "openrouter:google/gemini-3.8-flash": "00000000-0000-4000-8000-000000001229",
  "openrouter:openai/gpt-6-astra": "00000000-0000-4000-8000-000000001230",
  "openrouter:cohere/rerank-4-pro": "00000000-0000-4000-8000-000000001218",
  "openrouter:google/gemini-3.5-flash": "00000000-0000-4000-8000-000000001208",
  "openrouter:qwen/qwen3-reranker-8b": "00000000-0000-4000-8000-000000001219",
  "openrouter:qwen/qwen3-embedding-8b": "00000000-0000-4000-8000-000000001231",
  "openrouter:voyageai/rerank-2.5": "00000000-0000-4000-8000-000000001217",
  "openrouter:~google/gemini-pro-latest": "00000000-0000-4000-8000-000000001209"
} as const);

export type ProviderModelTemplateKey = keyof typeof providerModelTemplateIds;

export function providerModelTemplateId(templateKey: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(providerModelTemplateIds, templateKey)
    ? providerModelTemplateIds[templateKey as ProviderModelTemplateKey]
    : undefined;
}

export const providerConnectionTemplates = Object.freeze([
  Object.freeze({
    config: Object.freeze({
      allowPrivateNetwork: true,
      apiRoot: "http://127.0.0.1",
      authenticationMode: "none" as const,
      responseTimeoutMs: 300_000
    }),
    displayName: "Fake QSA",
    family: "fake",
    id: providerTemplateIds.fakeConnection,
    templateKey: "fake"
  }),
  Object.freeze({
    config: Object.freeze({
      allowPrivateNetwork: false,
      apiRoot: "https://api.openai.com/v1",
      authenticationMode: "bearer" as const,
      responseTimeoutMs: 300_000
    }),
    displayName: "OpenAI",
    family: "openai",
    id: providerTemplateIds.openAiConnection,
    templateKey: "openai"
  }),
  Object.freeze({
    config: Object.freeze({
      allowPrivateNetwork: false,
      apiRoot: "https://api.anthropic.com/v1",
      authenticationMode: "bearer" as const,
      responseTimeoutMs: 300_000
    }),
    displayName: "Anthropic",
    family: "anthropic",
    id: providerTemplateIds.anthropicConnection,
    templateKey: "anthropic"
  }),
  Object.freeze({
    config: Object.freeze({
      allowPrivateNetwork: false,
      apiRoot: "https://generativelanguage.googleapis.com/v1beta",
      authenticationMode: "bearer" as const,
      responseTimeoutMs: 300_000
    }),
    displayName: "Gemini",
    family: "gemini",
    id: providerTemplateIds.geminiConnection,
    templateKey: "gemini"
  }),
  Object.freeze({
    config: Object.freeze({
      allowPrivateNetwork: false,
      apiRoot: "https://api.deepseek.com",
      authenticationMode: "bearer" as const,
      responseTimeoutMs: 300_000
    }),
    displayName: "DeepSeek",
    family: "deepseek",
    id: providerTemplateIds.deepSeekConnection,
    templateKey: "deepseek"
  }),
  Object.freeze({
    config: Object.freeze({
      allowPrivateNetwork: false,
      apiRoot: "https://openrouter.ai/api/v1",
      authenticationMode: "bearer" as const,
      responseTimeoutMs: 300_000
    }),
    displayName: "OpenRouter",
    family: "openrouter",
    id: providerTemplateIds.openRouterConnection,
    templateKey: "openrouter"
  })
]);
