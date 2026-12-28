import type { AdminProviderModelClass } from "../contracts/adminProviders";
import type { ModelTokenPricing } from "./usage";

// Base token tariffs checked 2026-10-15, GPT-6.2, Claude Fable 5.2 and Gemini 4 Neon on 2026-11-19,
// GPT-6.1 Terra on 2026-11-25, GPT-6.3 Astra on 2026-12-11, Gemini Helium on 2026-12-18, Claude Opus and Sonnet 5.6, Sonnet 5.5,
// GPT-5.6 Sol, Gemini Pro Latest and DeepSeek V4.1 Flash 1214 on 2026-12-28. Image models have no catalog tariff, so their prices
// stay unknown.
// Runtime never refreshes saved prices.
// https://developers.openai.com/api/docs/pricing
// https://platform.claude.com/docs/en/about-claude/pricing
// https://ai.google.dev/gemini-api/docs/pricing
// https://api-docs.deepseek.com/quick_start/pricing/
// https://openrouter.ai/api/v1/models
type Tariff = readonly [input: number, read: number | null, write: number | null, output: number | null];
const openai: Record<string, Tariff> = {
  // Short-context card (input up to 272K tokens); the long-context card is not modeled.
  "gpt-6.3-astra": [8, 0.4, 10, 40],
  "gpt-6.2-astra": [8, 0.4, 10, 40],
  "gpt-6.2-sol": [2, 0.1, 2.5, 10],
  "gpt-6-astra": [10, 1, 12.5, 50],
  "gpt-6.1-sol": [2, 0.1, 2.5, 10],
  // Short-context card with 30-minute cache writes, the retention the adapter requests for GPT-6.
  "gpt-6.1-terra": [1, 0.05, 1.25, 5],
  "gpt-6-sol": [2, 0.2, 2.5, 10],
  "gpt-6-luna": [0.1, 0.01, 0.125, 0.5],
  // List price; the introductory price (4, 0.4, 5, 20) ran at least through 2026-11-21.
  "gpt-5.6-sol": [5, 0.5, 6.25, 30],
  "gpt-5.6-terra": [2, 0.2, 2.5, 12],
  "gpt-5.6-luna": [0.2, 0.02, 0.25, 1.2],
  "gpt-5.5": [5, 0.5, null, 30]
};
const anthropic: Record<string, Tariff> = {
  // The adapter never requests a one-hour lifetime; ephemeral defaults to five minutes.
  "claude-fable-5-2": [8, 0.2, 10, 40],
  "claude-fable-5-1": [10, 0.25, 12.5, 50],
  "claude-opus-5-6": [4, 0.2, 5, 20],
  "claude-sonnet-5-6": [2, 0.1, 2.5, 10],
  "claude-opus-5-5": [4, 0.2, 5, 20],
  "claude-sonnet-5-5": [2, 0.1, 2.5, 10],
  // Base card for prompts up to 100K tokens; the long-prompt card is not modeled.
  "claude-haiku-5-5": [0.1, 0.01, 0.125, 0.5],
  "claude-opus-5": [5, 0.5, 6.25, 25],
  "claude-opus-4-8": [5, 0.5, 6.25, 25],
  "claude-sonnet-5": [2, 0.2, 2.5, 10]
};
const gemini: Record<string, Tariff> = {
  // List prices after the introductory windows (Argon and Carbon from 2026-12-01, 3.6/3.8 Flash
  // from 2027-01-01); estimates overstate the cost until then instead of needing a later migration.
  // Carbon and Hydrogen checked 2026-11-13, Neon 2026-11-19, Helium 2026-12-18; Hydrogen, Neon and
  // Helium announce no price change. Helium keeps Hydrogen's price.
  // From 2027-01-12 Google charges cache writes on "all Gemini 4 models" at 1.25x input; it names no usage field for them,
  // so until a response reports write tokens their estimates stay at the input price. Helium is not named: no write price.
  "gemini-helium": [1.5, 0.075, null, 7.5],
  "gemini-4-neon": [3, 0.15, 3.75, 15],
  "gemini-4-carbon": [4, 0.2, 5, 20],
  "gemini-4-argon": [4, 0.2, 5, 20],
  "gemini-4-hydrogen": [1.5, 0.075, 1.875, 7.5],
  "gemini-3.8-flash": [1.5, 0.15, null, 7.5],
  "gemini-3.6-flash": [1.5, 0.15, null, 7.5],
  "gemini-3.5-flash": [1.5, 0.15, null, 9],
  "gemini-3.5-flash-lite": [0.3, 0.03, null, 2.5],
  "gemini-3.1-pro-preview": [2, 0.2, null, 12]
};
const deepseek: Record<string, Tariff> = {
  "deepseek-flash": [0.3, 0.006, null, 1.2],
  "deepseek-v4-flash": [0.3, 0.006, null, 1.2],
  "deepseek-v4-flash-vision-exp": [0.3, 0.006, null, 1.2],
  "deepseek-v4-pro": [1.32, 0.044, null, 3.96]
};
const openrouter: Record<string, Tariff> = {
  "openai/gpt-6.3-astra": openai["gpt-6.3-astra"],
  "openai/gpt-6.2-astra": openai["gpt-6.2-astra"],
  "openai/gpt-6.2-sol": openai["gpt-6.2-sol"],
  "openai/gpt-6-astra": openai["gpt-6-astra"],
  "openai/gpt-6.1-sol": openai["gpt-6.1-sol"],
  "openai/gpt-6.1-sol-pro": openai["gpt-6.1-sol"],
  "openai/gpt-6.1-terra": openai["gpt-6.1-terra"],
  "openai/gpt-6-sol": openai["gpt-6-sol"],
  "openai/gpt-6-sol-pro": openai["gpt-6-sol"],
  "openai/gpt-6-luna": openai["gpt-6-luna"],
  "openai/gpt-6-luna-pro": openai["gpt-6-luna"],
  "anthropic/claude-fable-5.2": anthropic["claude-fable-5-2"],
  "anthropic/claude-fable-5.1": anthropic["claude-fable-5-1"],
  "anthropic/claude-opus-5.6": anthropic["claude-opus-5-6"],
  "anthropic/claude-sonnet-5.6": anthropic["claude-sonnet-5-6"],
  "anthropic/claude-opus-5.5": anthropic["claude-opus-5-5"],
  "anthropic/claude-sonnet-5.5": anthropic["claude-sonnet-5-5"],
  "anthropic/claude-haiku-5.5": anthropic["claude-haiku-5-5"],
  "anthropic/claude-opus-5": anthropic["claude-opus-5"],
  "anthropic/claude-opus-4.8": anthropic["claude-opus-4-8"],
  "google/gemini-helium": gemini["gemini-helium"],
  "google/gemini-4-neon": gemini["gemini-4-neon"],
  "google/gemini-4-carbon": gemini["gemini-4-carbon"],
  "google/gemini-4-argon": gemini["gemini-4-argon"],
  "google/gemini-4-hydrogen": gemini["gemini-4-hydrogen"],
  "google/gemini-3.8-flash": gemini["gemini-3.8-flash"],
  "google/gemini-3.5-flash": gemini["gemini-3.5-flash"],
  // The alias follows Google's latest Pro, Gemini 4 Carbon since its release.
  "~google/gemini-pro-latest": gemini["gemini-4-carbon"],
  // OpenRouter's top-level default pricing; weekday UTC peak overrides are out of scope.
  // V4.1 Flash checked 2026-10-18, 1214 on 2026-12-28 at DeepSeek's own endpoint; 1017 and 1214 cost double on weekdays
  // UTC 01:00-04:00 and 06:00-10:00.
  "deepseek/deepseek-v4.1-flash-1214": [0.15, 0.003, null, 0.6],
  "deepseek/deepseek-v4.1-flash-1017": [0.15, 0.003, null, 0.6],
  "deepseek/deepseek-v4.1-flash": [0.04, 0.0016, null, 0.144],
  "deepseek/deepseek-v4-pro-0813": [0.66, 0.022, null, 1.98],
  // Perplexity Sonar is retired (2026-11-26); its tariff stays as the price migrations wrote it for the rows installations keep.
  "perplexity/sonar-pro-search": [3, null, null, 15]
};

// Embedding tariffs price input tokens only. The OpenRouter presets report each
// call's cost, so only deployments that report none need a tariff.
// https://developers.openai.com/api/docs/pricing ("Specialized models", checked 2026-10-07)
const openaiEmbeddings: Record<string, Tariff> = {
  "text-embedding-3-large": [0.13, null, null, null]
};

const tariffs: ReadonlyArray<readonly [AdminProviderModelClass, Readonly<Record<string, Record<string, Tariff>>>]> = [
  ["answer", { openai, anthropic, gemini, deepseek, openrouter }],
  ["embedding", { openai: openaiEmbeddings }]
];

// Web search fees in USD per 1,000 searches, checked 2026-10-07, for every answer
// tariff of the family; free monthly allowances are not modeled.
// OpenAI: "Web search (all models) $10.00 / 1k calls"; only `search` actions are billed.
//   https://developers.openai.com/api/docs/pricing
//   https://developers.openai.com/api/docs/guides/tools-web-search
// Anthropic: "$10 per 1,000 searches". https://platform.claude.com/docs/en/about-claude/pricing
// Gemini 3.x (every Gemini tariff above): "5,000 free search requests per month ...,
//   then $14 per 1,000 requests", charged per search query.
//   https://ai.google.dev/gemini-api/docs/pricing
//   https://ai.google.dev/gemini-api/docs/google-search
// DeepSeek publishes no search fee (https://api-docs.deepseek.com/quick_start/pricing/);
// OpenRouter reports each call's cost.
const webSearchFees: Readonly<Record<string, number>> = { openai: 10, anthropic: 10, gemini: 14 };

const catalog = new Map<string, Readonly<{ modelClass: AdminProviderModelClass; tariff: Tariff; webSearch: number | null }>>(
  tariffs.flatMap(([modelClass, providers]) => Object.entries(providers).flatMap(([provider, models]) =>
    Object.entries(models).map(([modelId, tariff]) => [`${provider}:${modelId}`, {
      modelClass, tariff, webSearch: modelClass === "answer" ? webSearchFees[provider] ?? null : null
    }] as const))));

/** Keyed by `<family>:<upstream model>`; codex-lb rows resolve to the `openai:` tariff. */
export const catalogModelPrices: Readonly<Record<string, ModelTokenPricing>> = Object.fromEntries(
  [...catalog].map(([key, { tariff: [input, read, write, output], webSearch }]) => [key, {
    inputTokenPriceUsdPerMillion: input,
    cachedInputTokenPriceUsdPerMillion: read,
    cacheWriteInputTokenPriceUsdPerMillion: write,
    outputTokenPriceUsdPerMillion: output,
    webSearchPriceUsdPerThousand: webSearch
  }])
);

/** The one model class a catalog tariff prices; rows of any other class never take it. */
export function catalogModelPriceClass(key: string): AdminProviderModelClass | null {
  return catalog.get(key)?.modelClass ?? null;
}

export function catalogModelTokenPricing(templateKey: string): ModelTokenPricing {
  return catalogModelPrices[templateKey] ?? {
    inputTokenPriceUsdPerMillion: null, cachedInputTokenPriceUsdPerMillion: null,
    cacheWriteInputTokenPriceUsdPerMillion: null, outputTokenPriceUsdPerMillion: null,
    webSearchPriceUsdPerThousand: null
  };
}
