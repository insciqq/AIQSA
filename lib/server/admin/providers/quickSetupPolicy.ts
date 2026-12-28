import type {
  AdminProviderQuickSetupCandidate,
  AdminProviderQuickSetupProviderId,
  AdminProviderQuickSetupSelection
} from "../../../contracts/adminProviderQuickSetup";
import {
  defaultProviderModels,
  type ProviderModelCatalogEntry
} from "../../../domain/catalog";
import {
  providerConnectionTemplates,
  providerModelTemplateId,
  type ProviderModelTemplateKey
} from "../../../domain/providerTemplates";
import {
  DEFAULT_PROVIDER_RESPONSE_TIMEOUT_MS,
  type ProviderConnectionConfiguration,
  type ProviderModelConfiguration
} from "../../providers/providerConfiguration";
import { supportsPdfInputAdapter } from "../../providers/pdfInputEvidence";

export const ADMIN_PROVIDER_QUICK_SETUP_POLICY_VERSION = 18;

type QuickSetupCandidateDefinition = Readonly<{
  candidateId: string;
  /**
   * Superseded model: kept only so a connection whose Quick Setup model it is
   * still completes key replacement and recovery. Setup never creates, turns
   * on, offers or suggests it.
   */
  legacy?: true;
  recommended: boolean;
  templateKey: ProviderModelTemplateKey;
}>;

export type AdminProviderQuickSetupPolicyCandidate = QuickSetupCandidateDefinition & Readonly<{
  configuration: ProviderModelConfiguration;
  displayName: string;
  model: ProviderModelCatalogEntry;
  modelId: string;
  provider: AdminProviderQuickSetupProviderId;
}>;

export type AdminProviderQuickSetupPolicy = Readonly<{
  candidates: readonly AdminProviderQuickSetupPolicyCandidate[];
  connection: Readonly<{
    configuration: ProviderConnectionConfiguration;
    displayName: string;
    id: string;
    templateKey: AdminProviderQuickSetupProviderId;
  }>;
  provider: AdminProviderQuickSetupProviderId;
  version: number;
}>;

const candidateDefinitions: Readonly<Record<
  AdminProviderQuickSetupProviderId,
  readonly QuickSetupCandidateDefinition[]
>> = Object.freeze({
  anthropic: Object.freeze([
    Object.freeze({
      candidateId: "p9-a5",
      recommended: true,
      templateKey: "anthropic:claude-opus-5-5"
    }),
    Object.freeze({
      candidateId: "p18-a9",
      recommended: false,
      templateKey: "anthropic:claude-opus-5-6"
    }),
    Object.freeze({
      candidateId: "p18-a10",
      recommended: false,
      templateKey: "anthropic:claude-sonnet-5-6"
    }),
    Object.freeze({
      candidateId: "p10-a6",
      recommended: false,
      templateKey: "anthropic:claude-sonnet-5-5"
    }),
    Object.freeze({
      candidateId: "p10-a7",
      recommended: false,
      templateKey: "anthropic:claude-haiku-5-5"
    }),
    Object.freeze({
      candidateId: "p13-a8",
      recommended: false,
      templateKey: "anthropic:claude-fable-5-2"
    }),
    Object.freeze({
      candidateId: "p7-a3",
      recommended: false,
      templateKey: "anthropic:claude-fable-5-1"
    }),
    Object.freeze({
      candidateId: "p2-a1",
      legacy: true,
      recommended: false,
      templateKey: "anthropic:claude-opus-5"
    }),
    Object.freeze({
      candidateId: "p2-a2",
      legacy: true,
      recommended: false,
      templateKey: "anthropic:claude-sonnet-5"
    }),
    Object.freeze({
      candidateId: "p7-a4",
      legacy: true,
      recommended: false,
      templateKey: "anthropic:claude-opus-4-8"
    })
  ]),
  deepseek: Object.freeze([
    Object.freeze({
      candidateId: "p8-d4",
      recommended: true,
      templateKey: "deepseek:deepseek-flash"
    }),
    Object.freeze({
      candidateId: "p6-d1",
      recommended: false,
      templateKey: "deepseek:deepseek-v4-pro"
    })
  ]),
  gemini: Object.freeze([
    Object.freeze({
      candidateId: "p2-g1",
      recommended: true,
      templateKey: "gemini:gemini-3.8-flash"
    }),
    Object.freeze({
      candidateId: "p13-g9",
      recommended: false,
      templateKey: "gemini:gemini-4-neon"
    }),
    Object.freeze({
      candidateId: "p12-g7",
      recommended: false,
      templateKey: "gemini:gemini-4-carbon"
    }),
    Object.freeze({
      candidateId: "p17-g10",
      recommended: false,
      templateKey: "gemini:gemini-helium"
    }),
    Object.freeze({
      candidateId: "p12-g8",
      recommended: false,
      templateKey: "gemini:gemini-4-hydrogen"
    }),
    Object.freeze({
      candidateId: "p2-g3",
      recommended: false,
      templateKey: "gemini:gemini-3.5-flash-lite"
    }),
    Object.freeze({
      candidateId: "p10-g6",
      legacy: true,
      recommended: false,
      templateKey: "gemini:gemini-4-argon"
    }),
    Object.freeze({
      candidateId: "p7-g5",
      legacy: true,
      recommended: false,
      templateKey: "gemini:gemini-3.6-flash"
    }),
    Object.freeze({
      candidateId: "p2-g2",
      legacy: true,
      recommended: false,
      templateKey: "gemini:gemini-3.5-flash"
    }),
    Object.freeze({
      candidateId: "p2-g4",
      legacy: true,
      recommended: false,
      templateKey: "gemini:gemini-3.1-pro-preview"
    })
  ]),
  openai: Object.freeze([
    Object.freeze({
      candidateId: "p13-o9",
      recommended: true,
      templateKey: "openai:gpt-6.2-sol"
    }),
    Object.freeze({
      candidateId: "p16-o12",
      recommended: false,
      templateKey: "openai:gpt-6.3-astra"
    }),
    Object.freeze({
      candidateId: "p13-o10",
      recommended: false,
      templateKey: "openai:gpt-6.2-astra"
    }),
    Object.freeze({
      candidateId: "p10-o8",
      recommended: false,
      templateKey: "openai:gpt-6.1-sol"
    }),
    Object.freeze({
      candidateId: "p14-o11",
      recommended: false,
      templateKey: "openai:gpt-6.1-terra"
    }),
    Object.freeze({
      candidateId: "p9-o6",
      recommended: false,
      templateKey: "openai:gpt-6-sol"
    }),
    Object.freeze({
      candidateId: "p9-o7",
      recommended: false,
      templateKey: "openai:gpt-6-luna"
    }),
    Object.freeze({
      candidateId: "p7-o4",
      recommended: false,
      templateKey: "openai:gpt-6-astra"
    }),
    Object.freeze({
      candidateId: "p2-o3",
      legacy: true,
      recommended: false,
      templateKey: "openai:gpt-5.6-sol"
    }),
    Object.freeze({
      candidateId: "p2-o1",
      legacy: true,
      recommended: false,
      templateKey: "openai:gpt-5.6-terra"
    }),
    Object.freeze({
      candidateId: "p2-o2",
      legacy: true,
      recommended: false,
      templateKey: "openai:gpt-5.6-luna"
    }),
    Object.freeze({
      candidateId: "p7-o5",
      legacy: true,
      recommended: false,
      templateKey: "openai:gpt-5.5"
    })
  ]),
  openrouter: Object.freeze([
    Object.freeze({
      candidateId: "p9-r7",
      recommended: true,
      templateKey: "openrouter:anthropic/claude-opus-5.5"
    }),
    Object.freeze({
      candidateId: "p18-r27",
      recommended: false,
      templateKey: "openrouter:anthropic/claude-opus-5.6"
    }),
    Object.freeze({
      candidateId: "p18-r28",
      recommended: false,
      templateKey: "openrouter:anthropic/claude-sonnet-5.6"
    }),
    Object.freeze({
      candidateId: "p10-r12",
      recommended: false,
      templateKey: "openrouter:anthropic/claude-sonnet-5.5"
    }),
    Object.freeze({
      candidateId: "p10-r13",
      recommended: false,
      templateKey: "openrouter:anthropic/claude-haiku-5.5"
    }),
    Object.freeze({
      candidateId: "p13-r20",
      recommended: false,
      templateKey: "openrouter:openai/gpt-6.2-sol"
    }),
    Object.freeze({
      candidateId: "p16-r25",
      recommended: false,
      templateKey: "openrouter:openai/gpt-6.3-astra"
    }),
    Object.freeze({
      candidateId: "p13-r21",
      recommended: false,
      templateKey: "openrouter:openai/gpt-6.2-astra"
    }),
    Object.freeze({
      candidateId: "p10-r14",
      recommended: false,
      templateKey: "openrouter:openai/gpt-6.1-sol"
    }),
    Object.freeze({
      candidateId: "p10-r15",
      recommended: false,
      templateKey: "openrouter:openai/gpt-6.1-sol-pro"
    }),
    Object.freeze({
      candidateId: "p14-r24",
      recommended: false,
      templateKey: "openrouter:openai/gpt-6.1-terra"
    }),
    Object.freeze({
      candidateId: "p13-r23",
      recommended: false,
      templateKey: "openrouter:google/gemini-4-neon"
    }),
    Object.freeze({
      candidateId: "p12-r18",
      recommended: false,
      templateKey: "openrouter:google/gemini-4-carbon"
    }),
    Object.freeze({
      candidateId: "p17-r26",
      recommended: false,
      templateKey: "openrouter:google/gemini-helium"
    }),
    Object.freeze({
      candidateId: "p12-r19",
      recommended: false,
      templateKey: "openrouter:google/gemini-4-hydrogen"
    }),
    Object.freeze({
      candidateId: "p9-r8",
      recommended: false,
      templateKey: "openrouter:openai/gpt-6-sol"
    }),
    Object.freeze({
      candidateId: "p9-r9",
      recommended: false,
      templateKey: "openrouter:openai/gpt-6-luna"
    }),
    Object.freeze({
      candidateId: "p9-r10",
      recommended: false,
      templateKey: "openrouter:openai/gpt-6-sol-pro"
    }),
    Object.freeze({
      candidateId: "p9-r11",
      recommended: false,
      templateKey: "openrouter:openai/gpt-6-luna-pro"
    }),
    Object.freeze({
      candidateId: "p1-r2",
      recommended: false,
      templateKey: "openrouter:google/gemini-3.8-flash"
    }),
    Object.freeze({
      candidateId: "p1-r3",
      recommended: false,
      templateKey: "openrouter:deepseek/deepseek-v4-pro-0813"
    }),
    Object.freeze({
      candidateId: "p18-r29",
      recommended: false,
      templateKey: "openrouter:deepseek/deepseek-v4.1-flash-1214"
    }),
    Object.freeze({
      candidateId: "p13-r22",
      recommended: false,
      templateKey: "openrouter:anthropic/claude-fable-5.2"
    }),
    Object.freeze({
      candidateId: "p7-r4",
      recommended: false,
      templateKey: "openrouter:anthropic/claude-fable-5.1"
    }),
    Object.freeze({
      candidateId: "p7-r5",
      recommended: false,
      templateKey: "openrouter:openai/gpt-6-astra"
    }),
    Object.freeze({
      candidateId: "p1-r1",
      legacy: true,
      recommended: false,
      templateKey: "openrouter:anthropic/claude-opus-5"
    }),
    Object.freeze({
      candidateId: "p11-r17",
      legacy: true,
      recommended: false,
      templateKey: "openrouter:deepseek/deepseek-v4.1-flash-1017"
    }),
    Object.freeze({
      candidateId: "p10-r16",
      legacy: true,
      recommended: false,
      templateKey: "openrouter:google/gemini-4-argon"
    }),
    Object.freeze({
      candidateId: "p8-r6",
      legacy: true,
      recommended: false,
      templateKey: "openrouter:deepseek/deepseek-v4.1-flash"
    })
  ])
});

function modelTemplate(templateKey: ProviderModelTemplateKey): ProviderModelCatalogEntry {
  const [provider, ...modelParts] = templateKey.split(":");
  const modelId = modelParts.join(":");
  const model = defaultProviderModels.find(
    (candidate) => candidate.provider === provider && candidate.modelId === modelId
  );
  if (!model) throw new Error("provider_quick_setup_policy_model_missing");
  return model;
}

export function providerModelConfigurationFromCatalogEntry(
  model: ProviderModelCatalogEntry
): ProviderModelConfiguration {
  if (model.adapterKind === "fake") {
    throw new Error("provider_quick_setup_policy_model_invalid");
  }
  const routeProvider = model.defaultParams.provider;
  const routeOnly = routeProvider && typeof routeProvider === "object" &&
    !Array.isArray(routeProvider)
    ? (routeProvider as Record<string, unknown>).only
    : null;
  const selectedProviders = Array.isArray(routeOnly)
    ? [...new Set(routeOnly.filter((value): value is string =>
        typeof value === "string" && Boolean(value.trim())
      ).map((value) => value.trim()))]
    : [];

  return {
    adapterKind: model.adapterKind,
    answerSelectable: model.answerSelectable !== false,
    capabilities: {
      ...model.capabilities,
      // Quick setup owns this declaration for its code-owned candidates, then
      // probes every exact deployment before direct input becomes effective.
      nativePdfInput: model.answerSelectable !== false && supportsPdfInputAdapter(model.adapterKind),
      ...(model.contextWindow === null ? {} : { contextWindow: model.contextWindow })
    },
    defaultParams: model.defaultParams,
    modelClass: "answer",
    ...(model.provider === "openrouter"
      ? {
          openRouterRouting: selectedProviders.length > 0
            ? { mode: "only_selected" as const, providers: selectedProviders }
            : { mode: "automatic" as const, providers: [] }
        }
      : {}),
    upstreamModelId: model.upstreamModelId
  };
}

function createPolicy(provider: AdminProviderQuickSetupProviderId): AdminProviderQuickSetupPolicy {
  const connection = providerConnectionTemplates.find(
    (candidate) => candidate.templateKey === provider
  );
  if (!connection || connection.family !== provider) {
    throw new Error("provider_quick_setup_policy_connection_missing");
  }
  return {
    candidates: candidateDefinitions[provider].map((definition) => {
      const model = modelTemplate(definition.templateKey);
      const modelId = providerModelTemplateId(definition.templateKey);
      if (!modelId) throw new Error("provider_quick_setup_policy_model_id_missing");
      return Object.freeze({
        ...definition,
        configuration: providerModelConfigurationFromCatalogEntry(model),
        displayName: model.displayName,
        model,
        modelId,
        provider
      });
    }),
    connection: {
      configuration: {
        ...connection.config,
        responseTimeoutMs: DEFAULT_PROVIDER_RESPONSE_TIMEOUT_MS
      },
      displayName: connection.displayName,
      id: connection.id,
      templateKey: provider
    },
    provider,
    version: ADMIN_PROVIDER_QUICK_SETUP_POLICY_VERSION
  };
}

const policies = Object.freeze({
  anthropic: createPolicy("anthropic"),
  deepseek: createPolicy("deepseek"),
  gemini: createPolicy("gemini"),
  openai: createPolicy("openai"),
  openrouter: createPolicy("openrouter")
});

export function adminProviderQuickSetupPolicy(
  provider: AdminProviderQuickSetupProviderId
): AdminProviderQuickSetupPolicy {
  return policies[provider];
}

export type AdminProviderQuickSetupPolicyDecision =
  | Readonly<{ candidate: AdminProviderQuickSetupPolicyCandidate; kind: "selected" }>
  | Readonly<{ candidates: AdminProviderQuickSetupCandidate[]; kind: "selection_required" }>
  | Readonly<{ kind: "selection_invalid" }>
  | Readonly<{ kind: "unsupported_catalog" }>;

export function decideAdminProviderQuickSetupModel(input: Readonly<{
  modelIds: readonly string[];
  policy: AdminProviderQuickSetupPolicy;
  selectedModel?: AdminProviderQuickSetupSelection;
}>): AdminProviderQuickSetupPolicyDecision {
  const observed = new Set(input.modelIds);
  if (input.selectedModel) {
    const candidate = input.policy.version === input.selectedModel.policyVersion
      ? input.policy.candidates.find(
          (entry) => entry.candidateId === input.selectedModel?.candidateId
        )
      : null;
    if (!candidate || candidate.legacy || !candidate.configuration.answerSelectable ||
      !observed.has(candidate.configuration.upstreamModelId)) {
      return { kind: "selection_invalid" };
    }
    return { candidate, kind: "selected" };
  }

  const recommendation = input.policy.candidates.find(
    (candidate) => !candidate.legacy && candidate.recommended &&
      observed.has(candidate.configuration.upstreamModelId)
  );
  if (recommendation) return { candidate: recommendation, kind: "selected" };

  const candidate = input.policy.candidates.find((entry) => !entry.legacy &&
    entry.configuration.answerSelectable && observed.has(entry.configuration.upstreamModelId));
  return candidate
    ? { candidate, kind: "selected" }
    : { kind: "unsupported_catalog" };
}
