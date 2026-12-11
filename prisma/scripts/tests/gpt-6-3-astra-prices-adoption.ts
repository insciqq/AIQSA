/** Synthetic predecessor state; migration-contract owns disposable targets. */
export const GPT_6_3_ASTRA_PRICES_MIGRATION = "20261211120000_gpt_6_3_astra_prices";

const CODEX_ENDPOINT = '{"allowPrivateNetwork":false,"apiRoot":"https://codex.example.test/backend-api/codex","authenticationMode":"bearer","responseTimeoutMs":300000}';
const GENERIC_ENDPOINT = '{"allowPrivateNetwork":false,"apiRoot":"https://llm.example.test/v1","authenticationMode":"bearer","responseTimeoutMs":300000}';

// Release 0.5.5 has no tariff for GPT-6.3 Astra: a row added from the Models menu stores priceSource
// 'admin' with unknown prices, which stays the administrator's. Only `catalog` rows of its identities
// adopt the tariff, codex-lb rows at the OpenAI price; other identities, model classes (the new
// Nano Banana 3 rows among them) and administrator prices stay as they were.
export const gpt63AstraPricesFixtureSql = `
INSERT INTO "ProviderConnection" (id, "displayName", family, "draftConfig", "activeConfig", "activeVersion", "activatedAt", "updatedAt")
VALUES ('model-1211-price-openai', 'Synthetic OpenAI', 'openai', '{}', '{}', 1, now(), now()),
  ('model-1211-price-openrouter', 'Synthetic OpenRouter', 'openrouter', '{}', '{}', 1, now(), now()),
  ('model-1211-price-gemini', 'Synthetic Gemini', 'gemini', '{}', '{}', 1, now(), now()),
  ('model-1211-price-codex', 'Synthetic codex-lb', 'openai_compatible', '${CODEX_ENDPOINT}', '${CODEX_ENDPOINT}', 1, now(), now()),
  ('model-1211-price-compatible', 'Synthetic compatible', 'openai_compatible', '${GENERIC_ENDPOINT}', '${GENERIC_ENDPOINT}', 1, now(), now());
INSERT INTO "ProviderModel" (id, "connectionId", provider, "modelId", "modelClass", "displayName", "templateKey", "priceSource",
  "inputTokenPriceUsdPerMillion", "outputTokenPriceUsdPerMillion", "webSearchPriceUsdPerThousand", capabilities, "defaultParams", "updatedAt")
VALUES
  ('model-1211-price-astra', 'model-1211-price-openai', 'openai', 'gpt-6.3-astra', 'answer', 'Synthetic Astra', 'openai:gpt-6.3-astra', 'catalog', NULL, NULL, NULL, '{}', '{}', now()),
  ('model-1211-price-codex-astra', 'model-1211-price-codex', 'openai_compatible', 'gpt-6.3-astra', 'answer', 'Synthetic codex Astra', NULL, 'catalog', NULL, NULL, NULL, '{}', '{}', now()),
  ('model-1211-price-astra-router', 'model-1211-price-openrouter', 'openrouter', 'openai/gpt-6.3-astra', 'answer', 'Synthetic routed Astra', NULL, 'catalog', NULL, NULL, NULL, '{}', '{}', now()),
  ('model-1211-price-admin', 'model-1211-price-openai', 'openai', 'gpt-6.3-astra', 'answer', 'Synthetic admin', NULL, 'admin', NULL, NULL, NULL, '{}', '{}', now()),
  ('model-1211-price-compatible-row', 'model-1211-price-compatible', 'openai_compatible', 'gpt-6.3-astra', 'answer', 'Synthetic generic', NULL, 'catalog', NULL, NULL, NULL, '{}', '{}', now()),
  ('model-1211-price-image', 'model-1211-price-gemini', 'gemini', 'gemini-nano-banana-3', 'image', 'Synthetic image', 'gemini:gemini-nano-banana-3', 'catalog', NULL, NULL, NULL, '{}', '{}', now()),
  ('model-1211-price-existing', 'model-1211-price-openai', 'openai', 'gpt-6.2-astra', 'answer', 'Synthetic existing', NULL, 'catalog', 9, 9, 9, '{}', '{}', now());
`;

export const gpt63AstraPricesProofSql = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM "ProviderModel" WHERE id = 'model-1211-price-astra' AND "priceSource" = 'catalog'
      AND "inputTokenPriceUsdPerMillion" = 8 AND "cachedInputTokenPriceUsdPerMillion" = 0.4
      AND "cacheWriteInputTokenPriceUsdPerMillion" = 10 AND "outputTokenPriceUsdPerMillion" = 40
      AND "webSearchPriceUsdPerThousand" = 10)
    OR NOT EXISTS (SELECT 1 FROM "ProviderModel" WHERE id = 'model-1211-price-codex-astra' AND "priceSource" = 'catalog'
      AND "inputTokenPriceUsdPerMillion" = 8 AND "cachedInputTokenPriceUsdPerMillion" = 0.4
      AND "cacheWriteInputTokenPriceUsdPerMillion" = 10 AND "outputTokenPriceUsdPerMillion" = 40
      AND "webSearchPriceUsdPerThousand" = 10)
    OR NOT EXISTS (SELECT 1 FROM "ProviderModel" WHERE id = 'model-1211-price-astra-router' AND "priceSource" = 'catalog'
      AND "inputTokenPriceUsdPerMillion" = 8 AND "cachedInputTokenPriceUsdPerMillion" = 0.4
      AND "cacheWriteInputTokenPriceUsdPerMillion" = 10 AND "outputTokenPriceUsdPerMillion" = 40
      AND "webSearchPriceUsdPerThousand" IS NULL)
  THEN RAISE EXCEPTION 'model_1211_catalog_prices_missing'; END IF;
  IF NOT EXISTS (SELECT 1 FROM "ProviderModel" WHERE id = 'model-1211-price-admin' AND "priceSource" = 'admin'
      AND "inputTokenPriceUsdPerMillion" IS NULL AND "outputTokenPriceUsdPerMillion" IS NULL AND "webSearchPriceUsdPerThousand" IS NULL)
  THEN RAISE EXCEPTION 'administrator_price_replaced'; END IF;
  IF EXISTS (SELECT 1 FROM "ProviderModel" WHERE id IN ('model-1211-price-compatible-row', 'model-1211-price-image')
      AND ("inputTokenPriceUsdPerMillion" IS NOT NULL OR "cachedInputTokenPriceUsdPerMillion" IS NOT NULL
        OR "cacheWriteInputTokenPriceUsdPerMillion" IS NOT NULL OR "outputTokenPriceUsdPerMillion" IS NOT NULL
        OR "webSearchPriceUsdPerThousand" IS NOT NULL))
    OR NOT EXISTS (SELECT 1 FROM "ProviderModel" WHERE id = 'model-1211-price-existing'
      AND "inputTokenPriceUsdPerMillion" = 9 AND "outputTokenPriceUsdPerMillion" = 9 AND "webSearchPriceUsdPerThousand" = 9)
  THEN RAISE EXCEPTION 'rows_outside_new_tariffs_changed'; END IF;
END $$;
`;
