import { createImageModelDiscovery } from "../../providers/imageModelDiscovery";
import { createOpenRouterDiscoveryClient } from "../../providers/openRouterDiscovery";
import { discoverNativeRoute, type NativeRouteDiscovery } from "./nativeRouting";
import type { AdminImageDiscoveredModel } from "../../../contracts/adminProviders";
import {
  providerResponseMaxBytes,
  readBoundedResponseText,
  withTimeoutSignal
} from "../../providers/network";
import {
  normalizeProviderConnectionConfiguration,
  providerAuthenticationMode,
  type ProviderConnectionConfiguration,
  type ProviderFamily,
  type ProviderModelClass
} from "../../providers/providerConfiguration";
import type { ProviderModelConfiguration } from "../../providers/providerConfiguration";
import {
  resolveProviderCredentialSource,
  type ProviderCredentialSource
} from "../../providers/providerCredentialSource";
import {
  createProviderSafeFetch,
  type ProviderSafeFetchOptions
} from "../../providers/providerSafeFetch";
import type {
  AdminCompatibleDiscoveredCapabilities,
  AdminCompatibleDiscoveredModel
} from "../../../contracts/adminProviders";

const MAX_CREDENTIAL_TEST_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MODEL_ID_LENGTH = 256;

export const MAX_PROVIDER_CREDENTIAL_TEST_MODELS = 1_000;

export type AdminProviderCredentialTesterInput = Readonly<{
  connection: ProviderConnectionConfiguration;
  family: ProviderFamily;
  modelClasses?: readonly ProviderModelClass[];
  nativeRoutingModels?: readonly ProviderModelConfiguration[];
  secret: ProviderCredentialSource | null;
  signal?: AbortSignal;
}>;

export type AdminProviderCredentialTestOutcome = Readonly<{
  method: "models_catalog";
  modelIds: string[];
  modelIdsByClass?: Readonly<Partial<Record<ProviderModelClass, string[]>>>;
  models?: AdminCompatibleDiscoveredModel[];
  imageModels?: AdminImageDiscoveredModel[];
  nativeRoutes?: Readonly<Record<string, NativeRouteDiscovery>>;
  /** Exact whole-catalog marker, observed before model-id deduplication. */
  responsesRequestIsolationDetected?: boolean;
}>;

export type AdminProviderCredentialTester = Readonly<{
  test(input: AdminProviderCredentialTesterInput): Promise<AdminProviderCredentialTestOutcome>;
}>;

export class AdminProviderCredentialTestError extends Error {
  readonly code = "provider_credential_test_failed" as const;

  constructor() {
    super("provider_credential_test_failed");
    this.name = "AdminProviderCredentialTestError";
  }
}

type CredentialTesterOptions = Readonly<{
  network?: Omit<ProviderSafeFetchOptions, "configuration">;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function modelId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized &&
    normalized.length <= MAX_MODEL_ID_LENGTH &&
    !/[\u0000-\u001f\u007f]/u.test(normalized)
    ? normalized
    : null;
}

function ownerMarker(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(value)
    ? value
    : undefined;
}

function firstInteger(values: readonly unknown[]): number | undefined {
  return values.find((value): value is number =>
    Number.isInteger(value) && Number(value) > 0 && Number(value) <= 10_000_000
  ) as number | undefined;
}

function safeControl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized && normalized.length <= 32 && !/[\u0000-\u001f\u007f]/u.test(normalized)
    ? normalized
    : null;
}

function controlOptions(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 16) return [];
  const options: string[] = [];
  for (const candidate of value) {
    const option = safeControl(isRecord(candidate) ? candidate.effort ?? candidate.mode : candidate);
    if (!option || options.includes(option)) continue;
    options.push(option);
  }
  return options;
}

function compatibleCapabilities(entry: Record<string, unknown>): AdminCompatibleDiscoveredCapabilities {
  const capabilities = isRecord(entry.capabilities) ? entry.capabilities : {};
  const metadata = isRecord(entry.metadata) ? entry.metadata : {};
  // Codex LB lists `persistent` among GPT-6.3 Astra's levels, but it is no `reasoning.effort` value: OpenAI's
  // persistent reasoning omits the effort, and Codex LB refused a request naming it with invalid_value (2026-12-11).
  const reasoningEfforts = controlOptions(
    metadata.supported_reasoning_levels ??
    entry.supported_reasoning_levels ??
    metadata.reasoning_efforts ??
    entry.reasoning_efforts
  ).filter((effort) => effort !== "persistent");
  const reasoningModes = controlOptions(
    metadata.supported_reasoning_modes ??
    entry.supported_reasoning_modes ??
    metadata.reasoning_modes ??
    entry.reasoning_modes
  );
  const reportedReasoning = [
    entry.supportsReasoning,
    entry.supports_reasoning,
    capabilities.supports_reasoning,
    metadata.supports_reasoning
  ].find((value): value is boolean => typeof value === "boolean");
  const reasoning = reportedReasoning ?? (reasoningEfforts.length > 0 ? true : undefined);
  const defaultReasoningEffort = safeControl(
    metadata.default_reasoning_level ??
    entry.default_reasoning_level ??
    metadata.default_reasoning_effort ??
    entry.default_reasoning_effort
  );
  const defaultReasoningMode = safeControl(
    metadata.default_reasoning_mode ?? entry.default_reasoning_mode
  );
  const contextWindow = firstInteger([
    entry.contextWindow,
    entry.context_length,
    // The Codex listing publishes `context_window`; its `max_context_window` is never used.
    entry.context_window,
    capabilities.context_length,
    metadata.context_window
  ]);
  const maxOutputTokens = firstInteger([
    entry.maxOutputTokens,
    entry.max_output_tokens,
    capabilities.max_output_tokens,
    metadata.max_output_tokens
  ]);
  const defaultMaxOutputTokens = firstInteger([
    entry.defaultMaxOutputTokens, entry.default_max_output_tokens,
    capabilities.default_max_output_tokens, metadata.default_max_output_tokens
  ]);
  // An explicit denial wins conflicting declarations. Missing and malformed
  // values stay unknown; all applicable initial probes still run independently.
  const hint = (values: readonly unknown[]): boolean | undefined =>
    values.includes(false) ? false : values.includes(true) ? true : undefined;
  const modalities = (value: unknown): boolean | undefined =>
    Array.isArray(value) && value.length <= 16 && value.every((item) =>
      typeof item === "string" && item.length <= 32)
      ? value.includes("image") : undefined;
  const toolCalling = hint([entry.supports_tool_use, entry.supports_tools,
    capabilities.supports_tool_use, capabilities.supports_tools, metadata.supports_tool_use]);
  const vision = hint([entry.supports_images, entry.supports_vision,
    capabilities.supports_images, capabilities.supports_vision,
    metadata.supports_images, metadata.supports_vision,
    modalities(entry.input_modalities), modalities(capabilities.input_modalities), modalities(metadata.input_modalities)]);
  const parallelToolCalls = hint([entry.supports_parallel_tool_calls,
    capabilities.supports_parallel_tool_calls, metadata.supports_parallel_tool_calls]);

  return {
    ...(contextWindow ? { contextWindow } : {}),
    ...(defaultMaxOutputTokens ? { defaultMaxOutputTokens } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(toolCalling === undefined ? {} : { toolCalling }),
    ...(vision === undefined ? {} : { vision }),
    ...(parallelToolCalls === undefined ? {} : { parallelToolCalls }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(reasoning && reasoningEfforts.length ? {
      reasoningEfforts,
      defaultReasoningEffort: defaultReasoningEffort && reasoningEfforts.includes(defaultReasoningEffort)
        ? defaultReasoningEffort
        : reasoningEfforts[0]!
    } : {}),
    ...(reasoning && reasoningModes.length ? {
      reasoningModes,
      defaultReasoningMode: defaultReasoningMode && reasoningModes.includes(defaultReasoningMode)
        ? defaultReasoningMode
        : reasoningModes[0]!
    } : {})
  };
}

function modelsFromCatalog(
  value: unknown,
  family: ProviderFamily,
  requiredOutputModality?: string
): AdminCompatibleDiscoveredModel[] {
  if (!isRecord(value)) {
    throw new AdminProviderCredentialTestError();
  }

  const entries = family === "gemini" ? value.models : value.data;
  if (!Array.isArray(entries) || entries.length > MAX_PROVIDER_CREDENTIAL_TEST_MODELS) {
    throw new AdminProviderCredentialTestError();
  }
  if (family === "gemini" && value.nextPageToken !== undefined) {
    throw new AdminProviderCredentialTestError();
  }

  const output: AdminCompatibleDiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (requiredOutputModality) {
      const architecture = isRecord(entry) && isRecord(entry.architecture)
        ? entry.architecture
        : null;
      if (!architecture || !Array.isArray(architecture.output_modalities) ||
        !architecture.output_modalities.includes(requiredOutputModality)) {
        continue;
      }
    }
    const rawId = isRecord(entry)
      ? modelId(family === "gemini" ? entry.name : entry.id)
      : null;
    const id = family === "gemini" && rawId?.startsWith("models/")
      ? modelId(rawId.slice("models/".length))
      : rawId;
    if (!id) throw new AdminProviderCredentialTestError();
    if (seen.has(id)) continue;
    seen.add(id);
    output.push({
      capabilities: family === "openai_compatible" && isRecord(entry)
        ? compatibleCapabilities(entry)
        : {},
      id,
      ...(family === "openai_compatible" && isRecord(entry) && ownerMarker(entry.owned_by)
        ? { ownedBy: ownerMarker(entry.owned_by) }
        : {})
    });
  }
  return output;
}

function answerCatalogPath(family: ProviderFamily): string {
  if (family === "openrouter") return "models/user";
  return family === "gemini" ? "models?pageSize=1000" : "models";
}

function requestedModelClasses(
  family: ProviderFamily,
  value: readonly ProviderModelClass[] | undefined
): ProviderModelClass[] {
  const classes = [...new Set(value ?? ["answer"])] as ProviderModelClass[];
  if (
    classes.length < 1 ||
    classes.some((modelClass) => modelClass !== "answer" &&
      modelClass !== "embedding" && modelClass !== "reranker" && modelClass !== "decision" && modelClass !== "image") ||
    (family !== "openai" && family !== "openai_compatible" && family !== "openrouter") &&
      classes.includes("embedding") ||
    family !== "openrouter" && (classes.includes("reranker") || classes.includes("decision")) ||
    (family === "anthropic" || family === "deepseek") && classes.includes("image")
  ) {
    throw new AdminProviderCredentialTestError();
  }
  return classes;
}

function authenticationHeaders(family: ProviderFamily, secret: string | null): Headers {
  const headers = new Headers({ accept: "application/json" });
  if (secret === null) return headers;
  if (family === "anthropic") {
    headers.set("anthropic-version", "2023-06-01");
    headers.set("x-api-key", secret);
  } else if (family === "gemini") {
    headers.set("x-goog-api-key", secret);
  } else {
    headers.set("authorization", `Bearer ${secret}`);
  }
  return headers;
}

export function createAdminProviderCredentialTester(
  options: CredentialTesterOptions = {}
): AdminProviderCredentialTester {
  return {
    async test(input) {
      try {
        const connection = normalizeProviderConnectionConfiguration(input.connection);
        const authenticationMode = providerAuthenticationMode(connection);
        const secret = authenticationMode === "none"
          ? input.secret === null
            ? null
            : (() => { throw new AdminProviderCredentialTestError(); })()
          : input.secret === null
            ? (() => { throw new AdminProviderCredentialTestError(); })()
            : await resolveProviderCredentialSource(
                input.secret,
                "provider_credential_test_failed"
              );
        const fetchFn = createProviderSafeFetch({
          configuration: connection,
          ...options.network
        });
        const timeout = withTimeoutSignal(input.signal, connection.responseTimeoutMs);
        try {
          const classes = requestedModelClasses(input.family, input.modelClasses);
          let responsesRequestIsolationDetected = true;
          const load = async (
            path: string,
            requiredOutputModality?: string
          ): Promise<AdminCompatibleDiscoveredModel[]> => {
            const response = await fetchFn(`${connection.apiRoot}/${path}`, {
              headers: authenticationHeaders(input.family, secret),
              method: "GET",
              redirect: "error",
              signal: timeout.signal
            });
            const text = await readBoundedResponseText(response, {
              maxBytes: Math.min(providerResponseMaxBytes(), MAX_CREDENTIAL_TEST_BODY_BYTES),
              signal: timeout.signal
            });
            if (!response.ok) throw new AdminProviderCredentialTestError();
            try {
              const catalog: unknown = JSON.parse(text);
              // Inspect every entry before the catalog projection drops metadata
              // and duplicate IDs. A duplicate with another owner is ambiguous.
              const allCodexLb = isRecord(catalog) && Array.isArray(catalog.data) &&
                catalog.data.length > 0 && catalog.data.every((entry) =>
                  isRecord(entry) && entry.owned_by === "codex-lb");
              const models = modelsFromCatalog(
                catalog,
                input.family,
                requiredOutputModality
              );
              responsesRequestIsolationDetected &&= allCodexLb;
              return models;
            } catch {
              throw new AdminProviderCredentialTestError();
            }
          };
          const answerModels = classes.includes("answer")
            ? await load(answerCatalogPath(input.family))
            : [];
          const embeddingModels = classes.includes("embedding")
            ? input.family === "openrouter"
              ? await load("embeddings/models")
              : await load(answerCatalogPath(input.family))
            : [];
          const rerankerModels = classes.includes("reranker")
            ? await load("models?output_modalities=rerank", "rerank")
            : [];
          const decisionModels = classes.includes("decision")
            ? await load("models?output_modalities=decisions", "decisions").catch((error: unknown) => {
              // An optional catalog outage must not discard the already
              // authenticated chat/retrieval catalogs. A decision-only check
              // still needs its own authentication evidence.
              if (input.signal?.aborted || !classes.some((kind) => kind !== "decision" && kind !== "image")) throw error;
              return [];
            }) : [];
          const imageModels = classes.includes("image") ? await createImageModelDiscovery({
            connection, family: input.family, secret, fetchFn
          }).models(timeout.signal).catch((error: unknown) => {
            // Image discovery is optional when another requested catalog has
            // already authenticated the key. The explicit image picker can retry.
            if (input.signal?.aborted || !classes.some((kind) => kind !== "image")) throw error;
            return [];
          }) : [];
          const modelIdsByClass = {
            answer: classes.includes("answer") ? answerModels.map(({ id }) => id) : [],
            embedding: embeddingModels.map(({ id }) => id),
            reranker: rerankerModels.map(({ id }) => id),
            ...(classes.includes("decision") ? { decision: decisionModels.map(({ id }) => id) } : {}),
            ...(classes.includes("image") ? { image: imageModels.map(({ id }) => id) } : {})
          };
          const models = [...new Map(
            [...answerModels, ...embeddingModels, ...rerankerModels, ...decisionModels]
              .map((model) => [model.id, model])
          ).values()];
          const nativeRoutes: Record<string, NativeRouteDiscovery> = {};
          if (input.family === "openrouter" && input.nativeRoutingModels?.length && secret) {
            const available = new Set([...models.map(({ id }) => id), ...imageModels.map(({ id }) => id)]);
            const discovery = createOpenRouterDiscoveryClient({ ...connection, bearerToken: secret, network: options.network });
            for (const model of input.nativeRoutingModels) {
              if (available.has(model.upstreamModelId) && model.openRouterRouting?.mode === "automatic" &&
                !nativeRoutes[model.upstreamModelId]) {
                nativeRoutes[model.upstreamModelId] = await discoverNativeRoute(discovery, model, timeout.signal);
              }
            }
          }
          return {
            method: "models_catalog",
            modelIds: [...new Set([...models.map(({ id }) => id), ...imageModels.map(({ id }) => id)])],
            ...(classes.includes("image") ? { imageModels } : {}),
            ...(input.nativeRoutingModels && input.family === "openrouter" ? { nativeRoutes } : {}),
            ...(input.modelClasses ? { modelIdsByClass } : {}),
            ...(input.family === "openai_compatible" ? { models, responsesRequestIsolationDetected } : {})
          };
        } finally {
          timeout.clear();
        }
      } catch {
        // Provider bodies, transport details, and credential-source errors are never surfaced.
        throw new AdminProviderCredentialTestError();
      }
    }
  };
}
