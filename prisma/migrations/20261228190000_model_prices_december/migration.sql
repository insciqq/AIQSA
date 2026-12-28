-- Catalog tariffs checked 2026-12-28 at https://platform.claude.com/docs/en/about-claude/pricing,
-- https://developers.openai.com/api/docs/pricing, https://ai.google.dev/gemini-api/docs/caching and OpenRouter's listing
-- (USD per 1M tokens; web search fees as in 20261008170000_web_search_prices):
-- * new: Claude Opus 5.6 and Sonnet 5.6, and DeepSeek V4.1 Flash 1214 through OpenRouter at DeepSeek's own price;
-- * corrected: GPT-5.6 Sol's list price after its introductory one, Claude Sonnet 5.5's cache read, and the Gemini Pro
--   Latest alias, which follows Gemini 4 Carbon;
-- * Gemini 4 cache writes at 1.25x input, charged from 2027-01-12.
-- Catalog identity mirrors providerModelCatalogKey (lib/server/admin/providers/providerModelPricing.ts):
-- the template key; else, for an answer row, `openai:<modelId>` on a codex-lb endpoint
-- (openai_compatible whose active, else draft, configuration has a boolean
-- responsesRequestIsolationDetected, or otherwise an apiRoot ending in /backend-api/codex)
-- and `<family>:<modelId>` on any Quick Setup family connection.
-- Only `catalog` rows adopt: administrator prices, unknown ones included, stay until the administrator restores the
-- catalog price.
WITH prices(template, input, cached, write, output) AS (VALUES
  ('anthropic:claude-opus-5-6', 4, 0.2, 5, 20),
  ('anthropic:claude-sonnet-5-6', 2, 0.1, 2.5, 10),
  ('anthropic:claude-sonnet-5-5', 2, 0.1, 2.5, 10),
  ('openai:gpt-5.6-sol', 5, 0.5, 6.25, 30),
  ('gemini:gemini-4-neon', 3, 0.15, 3.75, 15),
  ('gemini:gemini-4-carbon', 4, 0.2, 5, 20),
  ('gemini:gemini-4-argon', 4, 0.2, 5, 20),
  ('gemini:gemini-4-hydrogen', 1.5, 0.075, 1.875, 7.5),
  ('openrouter:anthropic/claude-opus-5.6', 4, 0.2, 5, 20),
  ('openrouter:anthropic/claude-sonnet-5.6', 2, 0.1, 2.5, 10),
  ('openrouter:anthropic/claude-sonnet-5.5', 2, 0.1, 2.5, 10),
  ('openrouter:google/gemini-4-neon', 3, 0.15, 3.75, 15),
  ('openrouter:google/gemini-4-carbon', 4, 0.2, 5, 20),
  ('openrouter:google/gemini-4-argon', 4, 0.2, 5, 20),
  ('openrouter:google/gemini-4-hydrogen', 1.5, 0.075, 1.875, 7.5),
  ('openrouter:~google/gemini-pro-latest', 4, 0.2, 5, 20),
  ('openrouter:deepseek/deepseek-v4.1-flash-1214', 0.15, 0.003, NULL, 0.6)
), web_search_prices(template, price) AS (VALUES
  ('anthropic:claude-opus-5-6', 10),
  ('anthropic:claude-sonnet-5-6', 10)
), identities AS (
  SELECT model.id, CASE
    WHEN model."templateKey" IS NOT NULL THEN model."templateKey"
    WHEN connection.family = 'openai_compatible' AND CASE jsonb_typeof(endpoint.config->'responsesRequestIsolationDetected')
      WHEN 'boolean' THEN (endpoint.config->>'responsesRequestIsolationDetected')::boolean
      ELSE right(endpoint.config->>'apiRoot', 18) = '/backend-api/codex' END THEN 'openai:' || model."modelId"
    WHEN connection.family IN ('openai', 'anthropic', 'gemini', 'deepseek', 'openrouter') THEN connection.family || ':' || model."modelId"
  END AS template
  FROM "ProviderModel" model
  JOIN "ProviderConnection" connection ON connection.id = model."connectionId"
  CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(connection."activeConfig") = 'object'
    THEN connection."activeConfig" ELSE connection."draftConfig" END AS config) endpoint
  WHERE model."modelClass" = 'answer'
)
UPDATE "ProviderModel" AS model SET
  "inputTokenPriceUsdPerMillion" = prices.input,
  "cachedInputTokenPriceUsdPerMillion" = prices.cached,
  "cacheWriteInputTokenPriceUsdPerMillion" = prices.write,
  "outputTokenPriceUsdPerMillion" = prices.output,
  "webSearchPriceUsdPerThousand" = COALESCE(web_search_prices.price, model."webSearchPriceUsdPerThousand")
FROM identities JOIN prices ON prices.template = identities.template
  LEFT JOIN web_search_prices ON web_search_prices.template = identities.template
WHERE model.id = identities.id AND model."priceSource" = 'catalog';
