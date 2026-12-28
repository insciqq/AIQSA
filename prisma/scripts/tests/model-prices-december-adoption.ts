/** Synthetic predecessor state; migration-contract owns disposable targets. */
export const MODEL_PRICES_DECEMBER_MIGRATION = "20261228190000_model_prices_december";

// Rows as release 0.5.8 stores them: catalog-priced rows of the corrected identities at their old tariff, a new model's
// row without one, and rows the migration must leave alone (administrator prices, image rows, other models).
export const modelPricesDecemberFixtureSql = `
INSERT INTO "ProviderConnection" (id, "displayName", family, "draftConfig", "activeConfig", "activeVersion", "activatedAt", "updatedAt")
VALUES ('model-1228-price-anthropic', 'Synthetic Anthropic', 'anthropic', '{}', '{}', 1, now(), now()),
  ('model-1228-price-gemini', 'Synthetic Gemini', 'gemini', '{}', '{}', 1, now(), now()),
  ('model-1228-price-openrouter', 'Synthetic OpenRouter', 'openrouter', '{}', '{}', 1, now(), now()),
  ('model-1228-price-codex', 'Synthetic gateway', 'openai_compatible', '{}', '{"apiRoot":"https://gateway.example.test/v1","responsesRequestIsolationDetected":true}', 1, now(), now());
INSERT INTO "ProviderModel" (id, "connectionId", provider, "modelId", "modelClass", "displayName", "templateKey", "priceSource",
  "inputTokenPriceUsdPerMillion", "cachedInputTokenPriceUsdPerMillion", "cacheWriteInputTokenPriceUsdPerMillion",
  "outputTokenPriceUsdPerMillion", "webSearchPriceUsdPerThousand", capabilities, "defaultParams", "updatedAt")
VALUES
  ('model-1228-price-opus', 'model-1228-price-anthropic', 'anthropic', 'claude-opus-5-6', 'answer', 'Synthetic Opus', 'anthropic:claude-opus-5-6', 'catalog', NULL, NULL, NULL, NULL, NULL, '{}', '{}', now()),
  ('model-1228-price-sonnet', 'model-1228-price-openrouter', 'openrouter', 'anthropic/claude-sonnet-5.5', 'answer', 'Synthetic Sonnet', NULL, 'catalog', 2, 0.2, 2.5, 10, NULL, '{}', '{}', now()),
  ('model-1228-price-sol', 'model-1228-price-codex', 'openai_compatible', 'gpt-5.6-sol', 'answer', 'Synthetic Sol', NULL, 'catalog', 4, 0.4, 5, 20, 10, '{}', '{}', now()),
  ('model-1228-price-carbon', 'model-1228-price-gemini', 'gemini', 'gemini-4-carbon', 'answer', 'Synthetic Carbon', NULL, 'catalog', 4, 0.2, NULL, 20, 14, '{}', '{}', now()),
  ('model-1228-price-flash', 'model-1228-price-openrouter', 'openrouter', 'deepseek/deepseek-v4.1-flash-1214', 'answer', 'Synthetic Flash', NULL, 'catalog', NULL, NULL, NULL, NULL, NULL, '{}', '{}', now()),
  ('model-1228-price-admin', 'model-1228-price-codex', 'openai_compatible', 'gpt-5.6-sol', 'answer', 'Synthetic admin', NULL, 'admin', 7, NULL, NULL, 7, NULL, '{}', '{}', now()),
  ('model-1228-price-image', 'model-1228-price-gemini', 'gemini', 'gemini-4-carbon', 'image', 'Synthetic image', NULL, 'catalog', NULL, NULL, NULL, NULL, NULL, '{}', '{}', now()),
  ('model-1228-price-helium', 'model-1228-price-gemini', 'gemini', 'gemini-helium', 'answer', 'Synthetic Helium', NULL, 'catalog', 1.5, 0.075, NULL, 7.5, 14, '{}', '{}', now());
`;

export const modelPricesDecemberProofSql = `
DO $$ DECLARE
  expected RECORD;
BEGIN
  FOR expected IN SELECT * FROM (VALUES
    ('model-1228-price-opus', 4, 0.2, 5, 20, 10),
    ('model-1228-price-sonnet', 2, 0.1, 2.5, 10, NULL),
    ('model-1228-price-sol', 5, 0.5, 6.25, 30, 10),
    ('model-1228-price-carbon', 4, 0.2, 5, 20, 14),
    ('model-1228-price-flash', 0.15, 0.003, NULL, 0.6, NULL),
    ('model-1228-price-admin', 7, NULL, NULL, 7, NULL),
    ('model-1228-price-image', NULL, NULL, NULL, NULL, NULL),
    ('model-1228-price-helium', 1.5, 0.075, NULL, 7.5, 14)
  ) AS row(id, input, cached, write, output, search) LOOP
    IF NOT EXISTS (SELECT 1 FROM "ProviderModel" model WHERE model.id = expected.id
        AND model."inputTokenPriceUsdPerMillion" IS NOT DISTINCT FROM expected.input::numeric
        AND model."cachedInputTokenPriceUsdPerMillion" IS NOT DISTINCT FROM expected.cached::numeric
        AND model."cacheWriteInputTokenPriceUsdPerMillion" IS NOT DISTINCT FROM expected.write::numeric
        AND model."outputTokenPriceUsdPerMillion" IS NOT DISTINCT FROM expected.output::numeric
        AND model."webSearchPriceUsdPerThousand" IS NOT DISTINCT FROM expected.search::numeric)
    THEN RAISE EXCEPTION 'model_1228_price_mismatch: %', expected.id; END IF;
  END LOOP;
END $$;
`;
