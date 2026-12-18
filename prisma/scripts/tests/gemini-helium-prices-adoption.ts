/** Synthetic predecessor state; migration-contract owns disposable targets. */
export const GEMINI_HELIUM_PRICES_MIGRATION = "20261218120000_gemini_helium_prices";

// Release 0.5.6 has no tariff for Gemini Helium: a row added from the Models menu stores priceSource
// 'admin' with unknown prices, which stays the administrator's. Only `catalog` rows of its identities
// adopt the tariff; Hydrogen, image rows and administrator prices stay as they were.
export const geminiHeliumPricesFixtureSql = `
INSERT INTO "ProviderConnection" (id, "displayName", family, "draftConfig", "activeConfig", "activeVersion", "activatedAt", "updatedAt")
VALUES ('model-1218-price-gemini', 'Synthetic Gemini', 'gemini', '{}', '{}', 1, now(), now()),
  ('model-1218-price-openrouter', 'Synthetic OpenRouter', 'openrouter', '{}', '{}', 1, now(), now());
INSERT INTO "ProviderModel" (id, "connectionId", provider, "modelId", "modelClass", "displayName", "templateKey", "priceSource",
  "inputTokenPriceUsdPerMillion", "outputTokenPriceUsdPerMillion", "webSearchPriceUsdPerThousand", capabilities, "defaultParams", "updatedAt")
VALUES
  ('model-1218-price-helium', 'model-1218-price-gemini', 'gemini', 'gemini-helium', 'answer', 'Synthetic Helium', 'gemini:gemini-helium', 'catalog', NULL, NULL, NULL, '{}', '{}', now()),
  ('model-1218-price-helium-router', 'model-1218-price-openrouter', 'openrouter', 'google/gemini-helium', 'answer', 'Synthetic routed Helium', NULL, 'catalog', NULL, NULL, NULL, '{}', '{}', now()),
  ('model-1218-price-admin', 'model-1218-price-gemini', 'gemini', 'gemini-helium', 'answer', 'Synthetic admin', NULL, 'admin', NULL, NULL, NULL, '{}', '{}', now()),
  ('model-1218-price-image', 'model-1218-price-gemini', 'gemini', 'gemini-helium', 'image', 'Synthetic image', NULL, 'catalog', NULL, NULL, NULL, '{}', '{}', now()),
  ('model-1218-price-hydrogen', 'model-1218-price-gemini', 'gemini', 'gemini-4-hydrogen', 'answer', 'Synthetic Hydrogen', NULL, 'catalog', 9, 9, 9, '{}', '{}', now());
`;

export const geminiHeliumPricesProofSql = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM "ProviderModel" WHERE id = 'model-1218-price-helium' AND "priceSource" = 'catalog'
      AND "inputTokenPriceUsdPerMillion" = 1.5 AND "cachedInputTokenPriceUsdPerMillion" = 0.075
      AND "cacheWriteInputTokenPriceUsdPerMillion" IS NULL AND "outputTokenPriceUsdPerMillion" = 7.5
      AND "webSearchPriceUsdPerThousand" = 14)
    OR NOT EXISTS (SELECT 1 FROM "ProviderModel" WHERE id = 'model-1218-price-helium-router' AND "priceSource" = 'catalog'
      AND "inputTokenPriceUsdPerMillion" = 1.5 AND "cachedInputTokenPriceUsdPerMillion" = 0.075
      AND "cacheWriteInputTokenPriceUsdPerMillion" IS NULL AND "outputTokenPriceUsdPerMillion" = 7.5
      AND "webSearchPriceUsdPerThousand" IS NULL)
  THEN RAISE EXCEPTION 'model_1218_catalog_prices_missing'; END IF;
  IF NOT EXISTS (SELECT 1 FROM "ProviderModel" WHERE id = 'model-1218-price-admin' AND "priceSource" = 'admin'
      AND "inputTokenPriceUsdPerMillion" IS NULL AND "outputTokenPriceUsdPerMillion" IS NULL AND "webSearchPriceUsdPerThousand" IS NULL)
  THEN RAISE EXCEPTION 'administrator_price_replaced'; END IF;
  IF EXISTS (SELECT 1 FROM "ProviderModel" WHERE id = 'model-1218-price-image'
      AND ("inputTokenPriceUsdPerMillion" IS NOT NULL OR "cachedInputTokenPriceUsdPerMillion" IS NOT NULL
        OR "cacheWriteInputTokenPriceUsdPerMillion" IS NOT NULL OR "outputTokenPriceUsdPerMillion" IS NOT NULL
        OR "webSearchPriceUsdPerThousand" IS NOT NULL))
    OR NOT EXISTS (SELECT 1 FROM "ProviderModel" WHERE id = 'model-1218-price-hydrogen'
      AND "inputTokenPriceUsdPerMillion" = 9 AND "outputTokenPriceUsdPerMillion" = 9 AND "webSearchPriceUsdPerThousand" = 9)
  THEN RAISE EXCEPTION 'rows_outside_new_tariffs_changed'; END IF;
END $$;
`;
